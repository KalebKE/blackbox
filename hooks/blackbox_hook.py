#!/usr/bin/env python3
"""Fail-open Claude Code / Codex hook bridge — appends agent lifecycle events.

Blackbox otherwise reconstructs agent behavior after the fact (transcript
replay, git history, pipeline gates). This captures it as it happens: one
JSONL line per hook event recording WHAT the agent was doing — thinking,
coding, reading, running a test, waiting on permission — so later analysis can
join real dollars and real deliveries against real activity.

Design rules, in priority order:

  1. NEVER interrupt the agent loop. Everything is wrapped in try/except, the
     exit status is always 0, and nothing is ever written to stderr. A broken
     hook must cost the operator nothing but missing data.
  2. FILE DROP, not network. Lines land in ~/.blackbox/agent-events.jsonl and
     a byte-offset scanner tails them, so events survive the dashboard being
     down and a --full rescan can replay them. (Same contract as
     scripts/blackbox-tag, which drops session tags the same way.)
  3. CLASSES, never content. Prompt text, command strings, tool arguments and
     tool output stay in the agent's own transcript. This process classifies
     in memory and writes only the class — "test", "commit", "edit".

Classification is a three-layer port of pixel-office's proven hook bridge
(~/Projects/pixel_office/pixel-office-libgdx/hooks/pixel_office_hook.py):
hook event -> state, tool name -> state/activity, bash command -> activity.
Blackbox stores more than pixel-office renders: the raw hook event name, the
raw tool name, and a success flag on every tool result rather than only on
tests and builds.

Wiring is `blackbox hooks install` (or `blackbox hooks print` to paste the
config yourself). Usage:

    blackbox_hook.py --provider claude|codex [--out PATH]

Output path precedence: --out > $BLACKBOX_AGENT_EVENTS >
$BLACKBOX_DIR/agent-events.jsonl > ~/.blackbox/agent-events.jsonl.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import uuid
from typing import Any

PROTOCOL_VERSION = 1

CODE_TOOLS = {"apply_patch", "edit", "write", "notebookedit"}
PLAN_TOOLS = {"update_plan", "enterplanmode", "plan"}
WAIT_TOOLS = {"request_user_input", "askuserquestion"}
READ_TOOLS = {
    "read",
    "glob",
    "grep",
    "websearch",
    "webfetch",
    "find",
    "open",
    "screenshot",
    "view_image",
}

# Substring markers over the (space-padded, lowercased) command. First match
# wins, so the order here IS the precedence: "./gradlew build test" counts as
# a test run, because the test result is the outcome worth recording.
TEST_MARKERS = (
    " test",
    "test ",
    "pytest",
    "jest",
    "vitest",
    "rspec",
    "xctest",
    "gradlew test",
    "gradle test",
)
BUILD_MARKERS = (
    " build",
    "build ",
    "compile",
    "assemble",
    "xcodebuild",
    "cargo build",
)
COMMIT_MARKERS = ("git commit", "git push", "gh pr create", "gh pr merge")
INSTALL_MARKERS = (
    "npm install",
    "yarn add",
    "pnpm add",
    "pip install",
    "cargo add",
    "go get",
    "bundle install",
)


def classify_command(command: str) -> str:
    normalized = f" {command.lower()} "
    if any(marker in normalized for marker in TEST_MARKERS):
        return "test"
    if any(marker in normalized for marker in BUILD_MARKERS):
        return "build"
    if any(marker in normalized for marker in COMMIT_MARKERS):
        return "commit"
    if any(marker in normalized for marker in INSTALL_MARKERS):
        return "install"
    return "command"


def classify_tool(tool_name: str, tool_input: Any, permission_mode: str) -> tuple[str, str]:
    """(state, activity) for a tool call. Suffix matching keeps MCP-prefixed
    names (mcp__server__read) classified like their bare equivalents."""
    name = tool_name.lower()
    if name in WAIT_TOOLS or any(name.endswith(value) for value in WAIT_TOOLS):
        return "waiting", "user_input"
    if permission_mode == "plan" or name in PLAN_TOOLS or any(
        name.endswith(value) for value in PLAN_TOOLS
    ):
        return "planning", "plan"
    if name in CODE_TOOLS or any(name.endswith(value) for value in CODE_TOOLS):
        return "coding", "edit"
    if name in READ_TOOLS or any(name.endswith(value) for value in READ_TOOLS):
        return "researching", "read"
    if name == "bash" or name.endswith("exec_command") or name.endswith("shell"):
        command = ""
        if isinstance(tool_input, dict):
            candidate = tool_input.get("command", tool_input.get("cmd", ""))
            if isinstance(candidate, str):
                command = candidate
        return "running", classify_command(command)
    if "read" in name or "search" in name or "list" in name:
        return "researching", "read"
    return "running", "tool"


# Strings that mean "the command never really ran", so the agent's work has
# no verdict: a rejected permission prompt, an interrupted run, or some OTHER
# hook erroring out. Scoring these as failures would make a careful operator
# look like a careless model.
NO_VERDICT_MARKERS = ("user rejected", "hook error", "interrupted by user")


def no_verdict(response: Any) -> bool:
    """True when the payload says the agent's work was never actually judged.

    Distinct from "no outcome reported": a missing response is silence, while
    a rejected prompt, an interruption, or ANOTHER tool's hook erroring out is
    positive evidence that this run cannot be scored against the model.
    """
    if isinstance(response, str):
        return any(marker in response.strip().lower() for marker in NO_VERDICT_MARKERS)
    if isinstance(response, dict):
        return response.get("interrupted") is True
    return False


def structured_success(response: Any) -> bool | None:
    """Best-effort outcome of a tool call. None when the harness reported
    nothing usable — an unknown outcome must never read as a failure.

    Claude Code reports NO exit code anywhere in the payload. Measured across
    3,768 successful and 346 failed tool results in real transcripts, it uses
    the SHAPE instead: a {stdout, stderr, interrupted, ...} object when the
    command succeeded, and a bare "Error: Exit code N" string when it did not.
    Codex and MCP servers do use explicit fields, so both paths are handled.
    """
    if no_verdict(response):
        return None
    if isinstance(response, str):
        text = response.strip().lower()
        if not text:
            return None
        # "Error: Exit code 1", and the zero case for harnesses that say so.
        if "exit code" in text:
            digits = text.split("exit code", 1)[1].strip().split()
            if digits and digits[0].isdigit():
                return int(digits[0]) == 0
            return False
        return not text.startswith("error")
    if not isinstance(response, dict):
        return None
    for key in ("exit_code", "exitCode", "status_code", "statusCode"):
        value = response.get(key)
        if isinstance(value, int):
            return value == 0
    for key in ("success", "ok"):
        value = response.get(key)
        if isinstance(value, bool):
            return value
    for key in ("is_error", "isError"):
        value = response.get(key)
        if isinstance(value, bool):
            return not value
    for key in ("metadata", "_meta"):
        nested = structured_success(response.get(key))
        if nested is not None:
            return nested
    # Claude Code's success shape: it only returns the structured object when
    # the command completed cleanly (0 of 3,768 such objects carried an error
    # marker). Checked LAST so an explicit field from any other harness wins.
    if "stdout" in response or "stderr" in response:
        return True
    return None


def map_hook(payload: dict[str, Any], provider: str, now_ms: int | None = None) -> dict[str, Any] | None:
    event_name = payload.get("hook_event_name")
    session_id = payload.get("session_id")
    if not isinstance(event_name, str) or not isinstance(session_id, str) or not session_id:
        return None

    agent_value = payload.get("agent_id")
    agent_id = agent_value if isinstance(agent_value, str) and agent_value else "main"
    permission_value = payload.get("permission_mode")
    permission_mode = permission_value if isinstance(permission_value, str) else "default"
    cwd_value = payload.get("cwd")
    cwd = cwd_value if isinstance(cwd_value, str) and cwd_value else os.getcwd()

    tool_name = payload.get("tool_name")
    tool = tool_name if isinstance(tool_name, str) and tool_name else None
    state: str | None = None
    activity: str | None = None
    success: bool | None = None

    if event_name == "SessionStart":
        # A compact is a continuation of the same session, not a new one.
        if payload.get("source") == "compact":
            return None
        state = "idle"
    elif event_name == "SessionEnd":
        state = "end"
    elif event_name == "UserPromptSubmit":
        state = "planning" if permission_mode == "plan" else "thinking"
    elif event_name == "PermissionRequest":
        state, activity = "waiting", "permission"
    elif event_name == "PreToolUse":
        state, activity = classify_tool(tool or "", payload.get("tool_input"), permission_mode)
    elif event_name == "PostToolUse":
        _, tool_activity = classify_tool(tool or "", payload.get("tool_input"), permission_mode)
        success = structured_success(payload.get("tool_response"))
        # The model resumes reasoning once a tool returns, and that reasoning
        # emits no hook of its own — without this transition the preceding
        # tool state would appear to run until the next tool call.
        #
        # The activity keeps the tool's real class rather than collapsing to
        # a generic "completed something": the event name already says this
        # is a completion, and throwing the class away here would make "did
        # that commit fail?" unanswerable forever after.
        state, activity = "thinking", tool_activity
        if tool_activity in {"test", "build"} and success is not None:
            state = "success" if success else "failure"
    elif event_name == "PostToolUseFailure":
        state = "failure"
        _, activity = classify_tool(tool or "", payload.get("tool_input"), permission_mode)
        # Claude Code fires this INSTEAD OF PostToolUse — a failed run emits
        # no PostToolUse at all, so leaving the outcome unset here makes every
        # failure invisible to run scoring and every pass rate read 100%.
        # The event name is itself the verdict; the response is consulted only
        # to spot the failures that are nobody's test failing.
        success = None if no_verdict(payload.get("tool_response")) else False
    elif event_name == "Stop":
        state = "idle"
    elif event_name == "SubagentStart":
        state, activity = "thinking", "subagent"
    elif event_name == "SubagentStop":
        state, activity = "end", "subagent"
    else:
        # Unknown hook: drop it rather than guess a state. A future harness
        # event should widen this map deliberately.
        return None

    ms = now_ms if now_ms is not None else time.time_ns() // 1_000_000
    event: dict[str, Any] = {
        "v": PROTOCOL_VERSION,
        # Per-event identity: the scanner keys dedup on it, so a --full
        # rescan re-reads the same lines idempotently while two genuinely
        # distinct events in the same millisecond stay distinct.
        "id": uuid.uuid4().hex,
        "provider": provider,
        "session_id": session_id,
        "agent_id": agent_id,
        "event": event_name,
        "ms": ms,
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ms / 1000)),
    }
    if tool is not None:
        event["tool"] = tool
    if state is not None:
        event["state"] = state
    if activity is not None:
        event["activity"] = activity
    if success is not None:
        event["success"] = success
    event["cwd"] = cwd
    return event


def out_path(explicit: str | None) -> str:
    if explicit:
        return explicit
    from_env = os.environ.get("BLACKBOX_AGENT_EVENTS")
    if from_env:
        return from_env
    base = os.environ.get("BLACKBOX_DIR") or os.path.join(os.path.expanduser("~"), ".blackbox")
    return os.path.join(base, "agent-events.jsonl")


def append(event: dict[str, Any], path: str) -> None:
    """One O_APPEND write of one line — atomic at this size, so concurrent
    agents interleave whole lines rather than corrupting each other."""
    line = json.dumps(event, separators=(",", ":")) + "\n"
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, line.encode("utf-8"))
    finally:
        os.close(fd)


def main() -> int:
    try:
        parser = argparse.ArgumentParser(add_help=False)
        parser.add_argument("--provider", required=True, choices=("claude", "codex"))
        parser.add_argument("--out", default=None)
        args = parser.parse_args()

        payload = json.load(sys.stdin)
        if isinstance(payload, dict):
            event = map_hook(payload, args.provider)
            if event is not None:
                append(event, out_path(args.out))
    except Exception:
        # Telemetry must never cost the operator a turn. Silence is the
        # contract: no stderr, no non-zero exit, no matter what happened.
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
