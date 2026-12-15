import { socketBus } from "./eventStore.js";
import { createNotifier, detectPlatform, runCommand, takeFocusReports, type Pending } from "./notify.js";
import { displayNameFor, getGroupCache, getSetting, groupThreadKey } from "./store.js";
import type { MessageRow } from "./types.js";

/** Chat name and sender for a notification (shared with the background daemon). */
export function describeMessage(msg: Pick<MessageRow, "group_id" | "peer_id" | "sender_nick" | "text">): Pending {
  const sender = displayNameFor(msg.group_id ?? null, msg.peer_id, msg.sender_nick ?? null);
  return msg.group_id
    ? {
        threadKey: groupThreadKey(msg.group_id),
        threadLabel: getGroupCache(msg.group_id)?.name || "Group",
        sender,
        text: msg.text,
        isGroup: true,
      }
    : { threadKey: msg.peer_id, threadLabel: sender, sender, text: msg.text, isGroup: false };
}

/** The app's notifier, fed by incoming messages; the UI reports the open chat and keystrokes. */
export const notifier = createNotifier({
  platform: detectPlatform(),
  enabled: () => getSetting("notifications") === "1",
  preview: () => getSetting("notify_preview") === "1",
  describe: describeMessage,
  run: runCommand,
  bell: () => process.stdout.write("\x07"),
  now: Date.now,
});

export function startNotifications(): () => void {
  const onIncoming = notifier.onIncoming;
  socketBus.on("incoming_message", onIncoming);

  // Ask the terminal for focus reports and take them out of stdin before Ink
  // reads it, so they never reach the composer as typed text.
  // shortcut: a report split across two reads gets through as input; rare, buffer the tail if it shows up.
  const stdin = process.stdin;
  const read = stdin.read;
  stdin.read = function (this: typeof stdin, size?: number) {
    for (;;) {
      const chunk = read.call(this, size);
      if (typeof chunk !== "string") return chunk;
      const { rest, focused } = takeFocusReports(chunk);
      if (focused !== undefined) notifier.setFocused(focused);
      if (rest) return rest;
    }
  } as typeof stdin.read;
  process.stdout.write("\x1b[?1004h");

  return () => {
    socketBus.off("incoming_message", onIncoming);
    process.stdout.write("\x1b[?1004l");
    stdin.read = read;
  };
}
