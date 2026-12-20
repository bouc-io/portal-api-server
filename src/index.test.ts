import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The entrypoint: refuses to start without token verification configured,
 * listens otherwise, and shuts down on SIGTERM/SIGINT (closing the
 * server, with a forced exit if that hangs).
 */

const boot = vi.hoisted(() => ({
  verificationOk: true,
  listen: vi.fn(),
  close: vi.fn(),
  closeIdle: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock("./lib/tracing", () => ({}));
vi.mock("./app", () => ({ default: { listen: boot.listen } }));
vi.mock("./lib/prisma", () => ({ prisma: { $disconnect: boot.disconnect } }));
vi.mock("./lib/tokenVerifier", () => ({
  assertVerificationConfigured: () => {
    if (!boot.verificationOk) throw new Error("OIDC_ISSUER is required");
  },
}));

let exit: ReturnType<typeof vi.spyOn>;
let signals: Record<string, () => void>;

beforeEach(() => {
  vi.resetModules();
  boot.verificationOk = true;
  boot.close.mockReset();
  boot.closeIdle.mockReset();
  boot.disconnect.mockReset().mockResolvedValue(undefined);
  boot.listen.mockReset().mockImplementation((_port, cb: () => void) => {
    cb();
    return { close: boot.close, closeIdleConnections: boot.closeIdle };
  });
  signals = {};
  vi.spyOn(process, "on").mockImplementation(((
    event: string,
    fn: () => void,
  ) => {
    signals[event] = fn;
    return process;
  }) as typeof process.on);
  // Throw so a refused start stops executing the module, as the real exit would.
  exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as typeof process.exit);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("index", () => {
  it("refuses to start without token verification configured", async () => {
    boot.verificationOk = false;
    await expect(import("./index")).rejects.toThrow("exit 1");
    expect(boot.listen).not.toHaveBeenCalled();
  });

  it("listens on PORT, defaulting to 3001", async () => {
    const saved = process.env.PORT;
    delete process.env.PORT;
    await import("./index");
    expect(boot.listen).toHaveBeenCalledWith(3001, expect.any(Function));
    expect(Object.keys(signals)).toEqual(["SIGTERM", "SIGINT"]);
    if (saved !== undefined) process.env.PORT = saved;
  });

  it("closes the server and the database pool on a signal, then exits 0", async () => {
    await import("./index");
    exit.mockImplementation((() => undefined) as typeof process.exit);
    signals.SIGTERM();
    expect(boot.close).toHaveBeenCalledOnce();
    expect(boot.closeIdle).toHaveBeenCalledOnce();
    await boot.close.mock.calls[0][0]();
    expect(boot.disconnect).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("still exits 0 when the database pool fails to close", async () => {
    boot.disconnect.mockRejectedValue(new Error("pool gone"));
    await import("./index");
    exit.mockImplementation((() => undefined) as typeof process.exit);
    signals.SIGTERM();
    await boot.close.mock.calls[0][0]();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("handles only the first signal", async () => {
    await import("./index");
    exit.mockImplementation((() => undefined) as typeof process.exit);
    signals.SIGTERM();
    signals.SIGINT();
    expect(boot.close).toHaveBeenCalledOnce();
  });

  it("forces an exit after 10s if the server will not close", async () => {
    vi.useFakeTimers();
    await import("./index");
    exit.mockImplementation((() => undefined) as typeof process.exit);
    signals.SIGINT();
    vi.advanceTimersByTime(10_000);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
