import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  stop: vi.fn(),
  clear: vi.fn(),
  send: vi.fn(),
  print: vi.fn(),
}));
vi.mock("@/lib/connector/services", () => ({ manageService: mocks.stop }));
vi.mock("@/lib/connector/state", () => ({
  clearConnection: mocks.clear,
  teamFetch: mocks.send,
}));
vi.mock("@/cli/args", () => ({ printJson: mocks.print }));
import { run } from "@/cli/commands/disconnect";
beforeEach(() => vi.resetAllMocks());
it("stops uploads before revocation and removes the local credential", async () => {
  mocks.send.mockResolvedValue({ ok: true });
  expect(await run()).toBe(0);
  expect(mocks.stop).toHaveBeenCalledWith("uninstall");
  expect(mocks.stop.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.send.mock.invocationCallOrder[0],
  );
  expect(mocks.clear).toHaveBeenCalled();
  expect(mocks.print).toHaveBeenCalledWith({
    disconnected: true,
    revoked: true,
    history_preserved: true,
  });
});
it("stops local uploads offline and reports that server revocation is still needed", async () => {
  mocks.send.mockRejectedValue(new Error("offline"));
  expect(await run()).toBe(1);
  expect(mocks.stop).toHaveBeenCalled();
  expect(mocks.clear).toHaveBeenCalled();
  expect(mocks.print).toHaveBeenCalledWith(
    expect.objectContaining({ disconnected: true, revoked: false }),
  );
});
