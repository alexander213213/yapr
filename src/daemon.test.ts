import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DIR = path.join(os.tmpdir(), `yapr-daemon-test-${process.pid}-${Date.now()}`);
fs.mkdirSync(TEST_DIR, { recursive: true });
process.env.YAPR_DATA_DIR = TEST_DIR;

const { createFrameHandler, createSeen, lockHolder, releaseLock, takeLock } = await import("./daemon.js");
const { launcherFor } = await import("./autostart.js");

describe("locks", () => {
  it("is held by a live pid, ignored when stale, and released only by its owner", () => {
    const file = path.join(TEST_DIR, "t.lock");
    expect(lockHolder(file)).toBeNull();
    expect(takeLock(file)).toBe(true);
    expect(lockHolder(file)).toBe(process.pid);
    fs.writeFileSync(file, "999999999"); // no such process
    expect(lockHolder(file)).toBeNull();
    expect(takeLock(file)).toBe(true);
    releaseLock(file);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("seen ids", () => {
  it("notifies once per id, survives a restart, and caps its size", () => {
    const file = path.join(TEST_DIR, "seen.json");
    const a = createSeen(file, 2);
    expect(a.add("m1")).toBe(true);
    expect(a.add("m1")).toBe(false);
    a.add("m2");
    a.add("m3"); // evicts m1
    const b = createSeen(file, 2);
    expect(b.add("m3")).toBe(false);
    expect(b.add("m1")).toBe(true);
  });
});

describe("frame handler", () => {
  const setup = () => {
    const seen = new Set<string>();
    const deps = {
      seen: { add: (id: string) => (seen.has(id) ? false : (seen.add(id), true)) },
      notify: vi.fn(),
      write: vi.fn(),
      onIdentified: vi.fn(),
      onKicked: vi.fn(),
    };
    return { deps, handle: createFrameHandler(deps) };
  };
  const incoming = (messageId: string) =>
    ({ v: 2, type: "incoming", from: "42", messageId, ciphertext: "x", nonce: "y", timestamp: 1 }) as const;

  it("notifies new messages once and never acks or sends receipts", () => {
    const { deps, handle } = setup();
    handle(incoming("m1"));
    handle(incoming("m1"));
    expect(deps.notify).toHaveBeenCalledTimes(1);
    expect(deps.notify.mock.calls[0]![0]).toMatchObject({ peer_id: "42", text: "" });
    expect(deps.write).not.toHaveBeenCalled();
  });

  it("answers pings and steps aside when signed out by another session", () => {
    const { deps, handle } = setup();
    handle({ v: 2, type: "ping" } as never);
    expect(deps.write.mock.calls.map((c) => (c[0] as { type: string }).type)).toEqual(["pong"]);
    handle({ v: 2, type: "error", code: "UNAUTH", message: "signed in from another device" } as never);
    expect(deps.onKicked).toHaveBeenCalledTimes(1);
  });
});

describe("launcherFor", () => {
  const node = "/opt/node's/bin/node";
  const script = "/usr/lib/node_modules/yapr/dist/index.js";

  it("writes a hidden Startup-folder script on Windows", () => {
    const l = launcherFor("win32", "C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\yapr\\dist\\index.js", "C:\\Users\\u", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" })!;
    expect(l.file).toContain(path.join("Start Menu", "Programs", "Startup", "yapr-daemon.vbs"));
    expect(l.contents).toBe('CreateObject("WScript.Shell").Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\npm\\yapr\\dist\\index.js"" daemon", 0, False\r\n');
  });

  it("uses a LaunchAgent on macOS, a systemd user unit on Linux, Termux:Boot on Android", () => {
    const mac = launcherFor("darwin", node, script, "/Users/u")!;
    expect(mac.file).toBe(path.join("/Users/u", "Library", "LaunchAgents", "dev.yapr.daemon.plist"));
    expect(mac.contents).toContain("<string>daemon</string>");
    const linux = launcherFor("linux", node, script, "/home/u", {})!;
    expect(linux.file).toBe(path.join("/home/u", ".config", "systemd", "user", "yapr-daemon.service"));
    expect(linux.contents).toContain(`ExecStart="${node}" "${script}" daemon`);
    const termux = launcherFor("android", node, script, "/data/home")!;
    expect(termux.contents).toContain(`exec '/opt/node'\\''s/bin/node' '${script}' daemon`);
    expect(launcherFor("aix", node, script)).toBeNull();
  });
});
