import { socketBus } from "./eventStore.js";
import { createNotifier, detectPlatform, runCommand } from "./notify.js";
import { displayNameFor, getGroupCache, getSetting, groupThreadKey } from "./store.js";

/** The app's notifier, fed by incoming messages; the UI reports the open chat and keystrokes. */
export const notifier = createNotifier({
  platform: detectPlatform(),
  enabled: () => getSetting("notifications") === "1",
  preview: () => getSetting("notify_preview") === "1",
  describe: (msg) => {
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
  },
  run: runCommand,
  bell: () => process.stdout.write("\x07"),
  now: Date.now,
});

export function startNotifications(): () => void {
  const onIncoming = notifier.onIncoming;
  socketBus.on("incoming_message", onIncoming);
  return () => socketBus.off("incoming_message", onIncoming);
}
