import { describe, expect, it, vi } from "vitest";
import {
  ACTIVE_WINDOW_MS,
  buildCommand,
  createNotifier,
  detectPlatform,
  shouldNotify,
  takeFocusReports,
  summarize,
  type Command,
  type Pending,
} from "./notify.js";
import type { MessageRow } from "./types.js";

const dm = (text: string, label = "Alice"): Pending => ({ threadKey: "u1", threadLabel: label, sender: label, text, isGroup: false });
const gm = (text: string, sender = "Bob"): Pending => ({ threadKey: "g:team", threadLabel: "Team", sender, text, isGroup: true });

describe("detectPlatform", () => {
  it("maps Termux to android whatever Node reports", () => {
    expect(detectPlatform("android", {})).toBe("android");
    expect(detectPlatform("linux", { TERMUX_VERSION: "0.118" })).toBe("android");
    expect(detectPlatform("linux", { PREFIX: "/data/data/com.termux/files/usr" })).toBe("android");
    expect(detectPlatform("linux", {})).toBe("linux");
    expect(detectPlatform("win32", {})).toBe("win32");
  });
});

describe("buildCommand", () => {
  it("uses each platform's own notifier", () => {
    expect(buildCommand("darwin", "T", "B")?.cmd).toBe("osascript");
    expect(buildCommand("win32", "T", "B")?.cmd).toBe("powershell.exe");
    expect(buildCommand("android", "T", "B")?.cmd).toBe("termux-notification");
    expect(buildCommand("linux", "T", "B")?.cmd).toBe("notify-send");
    expect(buildCommand("aix", "T", "B")).toBeNull();
  });

  it("passes text as data, never as script", () => {
    const evil = `"; rm -rf / #$(whoami)<b>`;
    const mac = buildCommand("darwin", evil, evil)!;
    expect(mac.args.slice(-2)).toEqual([evil, evil]);
    expect(mac.args.slice(0, -2).join(" ")).not.toContain("rm -rf");

    const win = buildCommand("win32", evil, evil)!;
    expect(win.env).toEqual({ YAPR_NOTIFY_TITLE: evil, YAPR_NOTIFY_BODY: evil });
    expect(win.args.join(" ")).not.toContain("rm -rf");

    const android = buildCommand("android", evil, evil)!;
    expect(android.args).toContain(evil);

    const linux = buildCommand("linux", "T", "a < b & c")!;
    expect(linux.args.at(-1)).toBe("a &lt; b &amp; c");
  });
});

describe("summarize", () => {
  it("hides message text unless preview is on", () => {
    expect(summarize([dm("secret")], false)).toEqual({ title: "Alice", body: "New message" });
    expect(summarize([dm("a"), dm("secret")], false)).toEqual({ title: "Alice", body: "2 new messages" });
    expect(JSON.stringify(summarize([gm("secret")], false))).not.toContain("secret");
  });

  it("shows the latest text with preview, prefixed by sender in groups", () => {
    expect(summarize([dm("hi\nthere")], true)).toEqual({ title: "Alice", body: "hi there" });
    expect(summarize([gm("lunch?")], true)).toEqual({ title: "Team", body: "Bob: lunch?" });
    expect(summarize([gm("one"), gm("two", "Cy")], true).body).toBe("2 new messages · Cy: two");
  });

  it("collapses several chats into one summary without text", () => {
    const out = summarize([dm("x"), gm("y"), dm("z", "Dee")], true);
    expect(out.title).toBe("yapr");
    expect(out.body).toBe("3 new messages in 2 chats: Alice, Team, Dee");
    expect(out.body).not.toContain("x");
  });

  it("truncates long bodies", () => {
    expect(summarize([dm("a".repeat(500))], true).body.length).toBeLessThanOrEqual(180);
  });
});

describe("shouldNotify", () => {
  const base = { enabled: true, openThread: "u1", now: 1_000_000 };
  it("skips the chat the user is actively in, notifies otherwise", () => {
    expect(shouldNotify("u1", { ...base, lastActivity: base.now - 1000 })).toBe(false);
    expect(shouldNotify("u2", { ...base, lastActivity: base.now - 1000 })).toBe(true);
    // Open but idle (terminal in the background): still notify.
    expect(shouldNotify("u1", { ...base, lastActivity: base.now - ACTIVE_WINDOW_MS })).toBe(true);
    expect(shouldNotify("u2", { ...base, enabled: false, lastActivity: 0 })).toBe(false);
  });

  it("with focus reports, notifies for the open chat only while the terminal is in the background", () => {
    const typing = { ...base, lastActivity: base.now - 1000 };
    expect(shouldNotify("u1", { ...typing, focused: false })).toBe(true);
    expect(shouldNotify("u1", { ...base, focused: true, lastActivity: 0 })).toBe(false);
    expect(shouldNotify("u2", { ...typing, focused: true })).toBe(true);
  });
});

describe("takeFocusReports", () => {
  it("strips focus reports and keeps the last one", () => {
    expect(takeFocusReports("hi")).toEqual({ rest: "hi" });
    expect(takeFocusReports("\x1b[O")).toEqual({ rest: "", focused: false });
    expect(takeFocusReports("a\x1b[O\x1b[Ib")).toEqual({ rest: "ab", focused: true });
    // Real keys starting with ESC [ stay untouched.
    expect(takeFocusReports("\x1b[A\x1b[13;2u")).toEqual({ rest: "\x1b[A\x1b[13;2u" });
  });
});

describe("createNotifier", () => {
  const msg = (peer: string, text: string): MessageRow => ({
    id: 1, peer_id: peer, direction: "in", message_id: text, group_id: null, sender_nick: null, text, created_at: 0, status: "received",
  });

  function setup(platform: Parameters<typeof buildCommand>[0], run: (c: Command) => Promise<void>) {
    const bell = vi.fn();
    const runs: Command[] = [];
    const n = createNotifier({
      platform,
      enabled: () => true,
      preview: () => true,
      describe: (m) => ({ ...dm(m.text, m.peer_id), threadKey: m.peer_id }),
      run: async (c) => { runs.push(c); return run(c); },
      bell,
      now: () => 1_000_000,
      debounceMs: 60_000, // flushed by hand below
    });
    return { n, bell, runs };
  }

  it("batches a burst into one native notification", async () => {
    const { n, bell, runs } = setup("linux", async () => {});
    n.onIncoming(msg("Ann", "one"));
    n.onIncoming(msg("Ann", "two"));
    await n.flush();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args.slice(-2)).toEqual(["Ann", "2 new messages · two"]);
    expect(bell).not.toHaveBeenCalled();
  });

  it("falls back to the bell for good once the notifier fails", async () => {
    const { n, bell, runs } = setup("linux", async () => { throw new Error("ENOENT"); });
    n.onIncoming(msg("Ann", "one"));
    await n.flush();
    n.onIncoming(msg("Ann", "two"));
    await n.flush();
    expect(runs).toHaveLength(1);
    expect(bell).toHaveBeenCalledTimes(2);
  });

  it("stays quiet for the chat being typed in", async () => {
    const { n, runs } = setup("linux", async () => {});
    n.setOpenThread("Ann");
    n.noteActivity();
    n.onIncoming(msg("Ann", "seen"));
    await n.flush();
    expect(runs).toHaveLength(0);
  });
});
