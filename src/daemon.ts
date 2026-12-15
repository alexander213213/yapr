import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { matchesPin, resolveEndpoint, resolveTlsOptions } from "./client.js";
import { describeMessage } from "./notifications.js";
import { createNotifier, detectPlatform, runCommand } from "./notify.js";
import { identifyRequest, parseServerFrame, pongFrame, type ServerFrame } from "./protocol.js";
import { resolveDataDir } from "./storage.js";
import { getSessionUser, getSetting } from "./store.js";
import type { MessageRow } from "./types.js";

/*
 * Background notifications while yapr is closed. The daemon signs in with the
 * stored session, raises a notification per new message, and never acks or
 * decrypts: unacked messages stay pending on the relay and replay to the TUI
 * on its next sign-in, exactly as if the daemon did not exist.
 *
 * The relay keeps one socket per account (a new sign-in kicks the old one), so
 * the daemon only connects while no TUI holds tui.lock, and after being kicked
 * it waits for a local TUI to come and go before signing in again.
 */

export const tuiLockPath = (dir: string) => path.join(dir, "tui.lock");
export const daemonLockPath = (dir: string) => path.join(dir, "daemon.lock");
const SEEN_FILE = "daemon-seen.json";
const SIGNED_IN_ELSEWHERE = "signed in from another device";
const TICK_MS = 3_000;
const MAX_FRAME_BYTES = 64 * 1024;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Pid holding a lock file, or null when absent, unreadable or left by a dead process. */
export function lockHolder(file: string): number | null {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(file, "utf8").trim());
  } catch {
    return null;
  }
  return Number.isInteger(pid) && pid > 0 && pidAlive(pid) ? pid : null;
}

/** Claims a lock for this process unless another live process holds it. */
export function takeLock(file: string): boolean {
  const holder = lockHolder(file);
  if (holder !== null && holder !== process.pid) return false;
  fs.writeFileSync(file, String(process.pid));
  return true;
}

export function releaseLock(file: string): void {
  if (lockHolder(file) !== process.pid) return;
  try {
    fs.rmSync(file);
  } catch {
    // Already gone.
  }
}

/** Message ids already notified, persisted so reconnect replays don't notify twice. */
export function createSeen(file: string, cap = 2000) {
  let ids: string[] = [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(parsed)) ids = parsed.filter((x): x is string => typeof x === "string").slice(-cap);
  } catch {
    // First run or corrupt file: start empty (worst case, one repeat notification).
  }
  const set = new Set(ids);
  return {
    /** True the first time an id is seen. */
    add(id: string): boolean {
      if (set.has(id)) return false;
      set.add(id);
      ids.push(id);
      while (ids.length > cap) set.delete(ids.shift()!);
      fs.writeFileSync(file, JSON.stringify(ids));
      return true;
    },
  };
}

/**
 * What the daemon does with each relay frame. It only ever writes pongs: no
 * acks (the TUI must still receive every message) and no reads or receipts.
 */
export function createFrameHandler(deps: {
  seen: { add(id: string): boolean };
  notify: (msg: MessageRow) => void;
  write: (frame: object) => void;
  onIdentified: () => void;
  onKicked: () => void;
}) {
  return (frame: ServerFrame) => {
    switch (frame.type) {
      case "identified":
        deps.onIdentified();
        break;
      case "ping":
        deps.write(pongFrame());
        break;
      case "incoming":
        if (deps.seen.add(frame.messageId)) {
          deps.notify({ peer_id: frame.from, group_id: frame.groupId ?? null, sender_nick: null, text: "" } as MessageRow);
        }
        break;
      case "error":
        if (frame.message === SIGNED_IN_ELSEWHERE) deps.onKicked();
        break;
    }
  };
}

/** Runs until the process is killed. Returns false when another daemon already runs. */
export function runDaemon(): boolean {
  const dir = resolveDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = daemonLockPath(dir);
  if (!takeLock(lock)) return false;
  process.on("exit", () => releaseLock(lock));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));

  const seen = createSeen(path.join(dir, SEEN_FILE));
  const notifier = createNotifier({
    platform: detectPlatform(),
    enabled: () => getSetting("notifications") === "1",
    preview: () => false, // never decrypts: no message text while nobody is watching
    describe: (msg) => describeMessage({ ...msg, text: "" }),
    run: runCommand,
    bell: () => {}, // no terminal to ring
    now: Date.now,
  });
  const tuiUp = () => lockHolder(tuiLockPath(dir)) !== null;

  let socket: tls.TLSSocket | null = null;
  let kicked = false; // stay off until a local TUI has come and gone
  let sawTui = false;
  let failures = 0;
  let nextAttemptAt = 0;

  const drop = () => {
    socket?.destroy();
    socket = null;
  };

  const connect = (user: { user_id: string; secret: string }) => {
    const { host, port } = resolveEndpoint();
    const trust = resolveTlsOptions();
    const s = tls.connect({ host, port, ...trust.options });
    socket = s;
    s.setEncoding("utf8");
    let buffer = "";
    const onFrame = createFrameHandler({
      seen,
      notify: notifier.onIncoming,
      write: (frame) => s.write(JSON.stringify(frame) + "\n"),
      onIdentified: () => {
        failures = 0;
      },
      onKicked: () => {
        kicked = true;
        sawTui = false;
        drop();
      },
    });
    s.once("secureConnect", () => {
      if (trust.pins && !matchesPin(s.getPeerCertificate().pubkey, trust.pins)) return void s.destroy();
      // The TUI may have started during the handshake: signing in now would kick it.
      if (tuiUp()) return void s.destroy();
      s.write(JSON.stringify(identifyRequest(user.user_id, user.secret)) + "\n");
    });
    s.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_FRAME_BYTES + 1024) return void s.destroy();
      for (let i = buffer.indexOf("\n"); i !== -1; i = buffer.indexOf("\n")) {
        const raw = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        const frame = raw ? parseServerFrame(raw) : null;
        if (frame) onFrame(frame);
      }
    });
    s.on("error", () => {}); // close follows
    s.once("close", () => {
      if (socket === s) socket = null;
      failures += 1;
      nextAttemptAt = Date.now() + Math.min(5 * 60_000, 2_000 * 2 ** Math.min(failures, 8));
    });
  };

  const tick = () => {
    if (tuiUp()) {
      sawTui = true;
      if (socket) drop();
      return;
    }
    if (kicked) {
      if (!sawTui) return; // kicked by another machine: don't fight it
      kicked = false;
      failures = 0;
      nextAttemptAt = 0;
    }
    if (socket || Date.now() < nextAttemptAt) return;
    if (getSetting("notifications") !== "1") return;
    const user = getSessionUser();
    if (user) connect(user);
  };

  setInterval(tick, TICK_MS);
  try {
    fs.watch(dir, (_event, name) => {
      if (name === "tui.lock") tick();
    });
  } catch {
    // Polling alone is enough.
  }
  tick();
  return true;
}
