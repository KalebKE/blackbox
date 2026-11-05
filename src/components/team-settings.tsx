"use client";
import { useEffect, useState } from "react";
import { AssessorSettings } from "./assessor-settings";
interface TeamSettingsData {
  role: string;
  member_id: string;
  repos: { id: string; name: string }[];
  members: { id: string; login: string; role: string; active: number }[];
  devices: {
    id: string;
    member_id: string | null;
    name: string;
    last_seen: string | null;
    revoked: number;
    status_json: string | null;
  }[];
}
export function TeamSettings() {
  const [data, setData] = useState<TeamSettingsData | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [repo, setRepo] = useState(""),
    [member, setMember] = useState(""),
    [service, setService] = useState(""),
    [serviceRepo, setServiceRepo] = useState(""),
    [token, setToken] = useState("");
  const load = async () => {
    const r = await fetch("/api/v1/team/settings", { cache: "no-store" }),
      value = await r.json();
    if (!r.ok) throw new Error(value.error);
    setData(value);
  };
  useEffect(() => {
    let active = true;
    fetch("/api/v1/team/settings", { cache: "no-store" })
      .then(async (r) => {
        const value = await r.json();
        if (!r.ok) throw new Error(value.error);
        if (active) setData(value);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  async function action(path: string, body: unknown) {
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/v1/team/" + path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        v = await r.json();
      if (!r.ok) throw new Error(v.error);
      if (v.token) setToken(v.token);
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
      return false;
    } finally {
      setBusy(false);
    }
  }
  if (!data) return <p role="status">{error || "Loading settings…"}</p>;
  const admin = data.role === "admin";
  return (
    <div className="team-settings">
      {error && (
        <p role="alert" className="team-error">
          {error}
        </p>
      )}
      {admin && (
        <section>
          <h2>Work-unit assessor</h2>
          <AssessorSettings />
        </section>
      )}
      <section>
        <h2>Repositories</h2>
        <ul>
          {data.repos.map((r) => (
            <li key={r.id}>
              <span>{r.name}</span>
              {admin && (
                <button
                  disabled={busy}
                  onClick={() => action("repos/remove", { id: r.id })}
                >
                  Stop collection
                </button>
              )}
            </li>
          ))}
        </ul>
        {!data.repos.length && (
          <p>Add a repository where your GitHub App is installed.</p>
        )}
        {admin && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (await action("repos", { name: repo })) setRepo("");
            }}
          >
            <label>
              Repository
              <input
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder="owner/repository"
                required
              />
            </label>
            <button disabled={busy}>Add repository</button>
          </form>
        )}
      </section>
      {admin && (
        <section>
          <h2>Members</h2>
          <ul>
            {data.members
              .filter((m) => m.active)
              .map((m) => (
                <li key={m.id}>
                  <span>
                    {m.login} · {m.role}
                  </span>
                  {m.id !== data.member_id && (
                    <button
                      disabled={busy}
                      onClick={() => action("members/revoke", { id: m.id })}
                    >
                      Revoke access
                    </button>
                  )}
                </li>
              ))}
          </ul>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (await action("members", { login: member })) setMember("");
            }}
          >
            <label>
              GitHub username
              <input
                value={member}
                onChange={(e) => setMember(e.target.value)}
                required
              />
            </label>
            <button disabled={busy}>Invite member</button>
          </form>
        </section>
      )}
      <section>
        <h2>Machines</h2>
        <p>
          Connect a machine with{" "}
          <code>
            blackbox connect{" "}
            {typeof window === "undefined"
              ? "https://blackbox.example"
              : window.location.origin}
          </code>
        </p>
        <ul>
          {data.devices.map((d) => {
            const status = d.status_json ? JSON.parse(d.status_json) : null;
            return (
              <li key={d.id}>
                <span>
                  <strong>{d.name}</strong>
                  <small>
                    {d.revoked
                      ? "Revoked"
                      : d.last_seen
                        ? "Last upload " +
                          new Date(d.last_seen).toLocaleString()
                        : "Waiting for first upload"}
                    {status &&
                      ` · ${status.pending} pending · ${status.rejected} rejected`}
                  </small>
                  {status?.error && (
                    <small className="team-error">{status.error}</small>
                  )}
                </span>
                {!d.revoked && (
                  <button
                    disabled={busy}
                    onClick={() => action("devices/revoke", { id: d.id })}
                  >
                    Revoke
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>
      {admin && (
        <section>
          <h2>CI connection</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void action("devices/service", {
                name: service,
                repos: [serviceRepo],
                verifier:
                  (e.nativeEvent as SubmitEvent).submitter?.getAttribute(
                    "value",
                  ) === "verification",
              });
            }}
          >
            <label>
              Name
              <input
                value={service}
                onChange={(e) => setService(e.target.value)}
                required
                placeholder="GitHub Actions"
              />
            </label>
            <label>
              Repository
              <select
                required
                value={serviceRepo}
                onChange={(e) => setServiceRepo(e.target.value)}
              >
                <option value="">Select repository</option>
                {data.repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={busy}>Create telemetry credential</button>
            <button disabled={busy} value="verification">
              Create verification credential
            </button>
          </form>
          {token && (
            <label>
              Save this credential in your CI secrets; it is shown once.
              <input type="password" readOnly value={token} />
              <button onClick={() => navigator.clipboard.writeText(token)}>
                Copy credential
              </button>
            </label>
          )}
        </section>
      )}
      <form method="post" action="/api/v1/team/auth/logout">
        <button>Sign out</button>
      </form>
    </div>
  );
}
