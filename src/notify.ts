import { execFile } from "node:child_process";
import type { MessageRow } from "./types.js";

/**
 * Desktop/phone notifications for incoming messages. No dependencies: each OS
 * gets its own built-in notifier, run with execFile (never a shell) so message
 * text can't inject commands. When the notifier is missing or fails, it falls
 * back to the terminal bell for the rest of the session.
 */

export type Platform = NodeJS.Platform | "android";
export type Command = { cmd: string; args: string[]; env?: Record<string, string> };

/** Termux's Node reports "android"; some builds report "linux" but set TERMUX_VERSION. */
export function detectPlatform(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): Platform {
  if (platform === "android" || env.TERMUX_VERSION || env.PREFIX?.includes("com.termux")) return "android";
  return platform;
}

// powershell.exe 5.1 ships with Windows and can reach the WinRT toast API (pwsh 7 cannot).
// Text arrives through env vars and CreateTextNode, so it is never parsed as script or XML.
// shortcut: borrows PowerShell's app id, so toasts are labelled "Windows PowerShell"; register an AUMID for a "yapr" label.
const WINDOWS_TOAST = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$text = $xml.GetElementsByTagName('text')
$text.Item(0).AppendChild($xml.CreateTextNode($env:YAPR_NOTIFY_TITLE)) > $null
$text.Item(1).AppendChild($xml.CreateTextNode($env:YAPR_NOTIFY_BODY)) > $null
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
`;

/** The native notifier invocation for a platform, or null when there is none (bell only). */
export function buildCommand(platform: Platform, title: string, body: string): Command | null {
  switch (platform) {
    case "darwin":
      // Passed as argv to the AppleScript, so quotes in the text need no escaping.
      return {
        cmd: "osascript",
        args: [
          "-e", "on run argv",
          "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e", "end run",
          title, body,
        ],
      };
    case "win32":
      return {
        cmd: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_TOAST, "utf16le").toString("base64")],
        env: { YAPR_NOTIFY_TITLE: title, YAPR_NOTIFY_BODY: body },
      };
    case "android":
      // Needs the Termux:API app plus `pkg install termux-api`. A fixed id replaces
      // the previous notification instead of stacking one per message.
      return { cmd: "termux-notification", args: ["--id", "yapr", "--group", "yapr", "--title", title, "--content", body] };
    case "linux":
    case "freebsd":
    case "openbsd":
    case "netbsd":
      // notify-send bodies may be rendered as markup by the notification daemon.
      return { cmd: "notify-send", args: ["--app-name=yapr", title, escapeMarkup(body)] };
    default:
      return null;
  }
}

function escapeMarkup(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const MAX_BODY = 180;

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_BODY ? `${flat.slice(0, MAX_BODY - 1)}…` : flat;
}

/** What a pending message needs for its notification; resolved when it arrives. */
export type Pending = { threadKey: string; threadLabel: string; sender: string; text: string; isGroup: boolean };

/**
 * Collapse a burst (e.g. an offline inbox replay) into one notification.
 * Without preview, only chat names and counts are shown: message text never
 * reaches the OS notification history.
 */
export function summarize(pending: Pending[], preview: boolean): { title: string; body: string } {
  const threads = [...new Set(pending.map((p) => p.threadKey))];
  const last = pending[pending.length - 1]!;
  const count = pending.length;
  const many = `${count} new messages`;

  if (threads.length > 1) {
    const names = [...new Set(pending.map((p) => p.threadLabel))];
    const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "");
    return { title: "yapr", body: oneLine(`${many} in ${threads.length} chats: ${shown}`) };
  }
  if (!preview) {
    return { title: last.threadLabel, body: count === 1 ? "New message" : many };
  }
  const line = last.isGroup ? `${last.sender}: ${last.text}` : last.text;
  return { title: last.threadLabel, body: oneLine(count === 1 ? line : `${many} · ${line}`) };
}

/** Without focus reports: someone typing in the open chat within this window is looking at it. */
export const ACTIVE_WINDOW_MS = 60_000;

/**
 * The open chat is watched only while yapr's terminal has focus. `focused` is
 * undefined until the terminal sends a focus report (some never do); recent
 * typing stands in for it until then.
 */
export function shouldNotify(
  threadKey: string,
  state: { enabled: boolean; openThread?: string | undefined; focused?: boolean | undefined; lastActivity: number; now: number }
): boolean {
  if (!state.enabled) return false;
  const looking = state.focused ?? state.now - state.lastActivity < ACTIVE_WINDOW_MS;
  return !(state.openThread === threadKey && looking);
}

/** Focus reports (DECSET 1004): ESC [ I when the terminal gains focus, ESC [ O when it loses it. */
const FOCUS_REPORT = /\x1b\[([IO])/g;

/** Strips focus reports from a stdin chunk; `focused` is the last one in it, if any. */
export function takeFocusReports(chunk: string): { rest: string; focused?: boolean } {
  let focused: boolean | undefined;
  const rest = chunk.replace(FOCUS_REPORT, (_, c: string) => {
    focused = c === "I";
    return "";
  });
  return focused === undefined ? { rest } : { rest, focused };
}

export type NotifierDeps = {
  platform: Platform;
  enabled: () => boolean;
  preview: () => boolean;
  describe: (msg: MessageRow) => Pending;
  run: (command: Command) => Promise<void>;
  bell: () => void;
  now: () => number;
  /** Quiet period that ends a burst; short enough to feel immediate. */
  debounceMs?: number;
};

export function createNotifier(deps: NotifierDeps) {
  const debounceMs = deps.debounceMs ?? 800;
  let openThread: string | undefined;
  let lastActivity = 0;
  let focused: boolean | undefined;
  let nativeWorks = true;
  let queue: Pending[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = async () => {
    timer = undefined;
    const batch = queue;
    queue = [];
    if (batch.length === 0) return;
    const { title, body } = summarize(batch, deps.preview());
    const command = nativeWorks ? buildCommand(deps.platform, title, body) : null;
    if (!command) return deps.bell();
    try {
      await deps.run(command);
    } catch {
      // Notifier missing (ENOENT) or refused: stop retrying it this session.
      nativeWorks = false;
      deps.bell();
    }
  };

  return {
    setOpenThread(key: string | undefined) {
      openThread = key;
    },
    noteActivity() {
      lastActivity = deps.now();
    },
    setFocused(value: boolean) {
      focused = value;
    },
    onIncoming(msg: MessageRow) {
      const pending = deps.describe(msg);
      if (!shouldNotify(pending.threadKey, { enabled: deps.enabled(), openThread, focused, lastActivity, now: deps.now() })) return;
      queue.push(pending);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void flush(), debounceMs);
    },
    /** For tests and shutdown: send whatever is queued now. */
    flush,
  };
}

/** Runs a notifier; rejects on a missing binary, non-zero exit or timeout. */
export function runCommand(command: Command): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command.cmd,
      command.args,
      { env: { ...process.env, ...command.env }, timeout: 15_000, windowsHide: true },
      (err) => (err ? reject(err) : resolve())
    );
  });
}
