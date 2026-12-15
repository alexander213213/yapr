#!/usr/bin/env node
import fs from "node:fs";

const HELP = `yapr — end-to-end encrypted terminal messenger

Usage:
  yapr                     open the messenger
  yapr add <id> <name>     save a contact (prints the command they run to add you back)
  yapr daemon install      notify about new messages while yapr is closed (starts at login)
  yapr daemon uninstall    stop background notifications
  yapr daemon status       show whether they are installed and running
  yapr daemon              run the background notifier in the foreground
  yapr --version           print the version
  yapr --help              show this help
`;

function version(): string {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

async function daemonCommand(sub: string | undefined): Promise<number> {
  if (sub === undefined) {
    const { runDaemon } = await import("./daemon.js");
    if (!runDaemon()) {
      console.log("yapr daemon is already running.");
      return 0;
    }
    return -1; // keep running
  }
  const autostart = await import("./autostart.js");
  if (sub === "install") {
    const file = await autostart.installAutostart();
    console.log(`Background notifications on. Starts at login via ${file}`);
    return 0;
  }
  if (sub === "uninstall") {
    await autostart.uninstallAutostart();
    console.log("Background notifications off.");
    return 0;
  }
  if (sub === "status") {
    const s = autostart.autostartStatus();
    console.log(`installed: ${s.installed ? "yes" : "no"}${s.file ? ` (${s.file})` : ""}\nrunning:   ${s.running ? "yes" : "no"}`);
    return 0;
  }
  process.stderr.write(`unknown daemon command: ${sub}\n\n${HELP}`);
  return 2;
}

/** `yapr add <id> <name...>`: saves a contact without opening the TUI. */
async function addCommand(args: string[]): Promise<number> {
  const [rawId, ...nameParts] = args;
  const name = nameParts.join(" ").trim();
  if (!rawId || !name) {
    process.stderr.write("usage: yapr add <id> <name>\n");
    return 2;
  }
  const [{ validateMemberIdInput }, store] = await Promise.all([import("./groupAddIdModal.js"), import("./store.js")]);
  const me = store.getSessionUser();
  const check = validateMemberIdInput(rawId, [], me?.user_id ?? "");
  if (!check.ok) {
    process.stderr.write(`${check.error}\n`);
    return 1;
  }
  const res = store.addNewContact(check.id, name);
  if (!res.ok) {
    process.stderr.write(`${res.message ?? "Could not save the contact."}\n`);
    return 1;
  }
  console.log(`Added ${name} (${check.id}). Open yapr to message them.`);
  if (me) {
    const myName = store.getSetting("nickname").trim() || "<your name>";
    console.log(`They can add you with:  yapr add ${me.user_id} ${myName}`);
  }
  return 0;
}

async function runTui(): Promise<void> {
  if (!process.stdout.isTTY) {
    process.stderr.write("yapr needs an interactive terminal (stdout is not a TTY).\n");
    process.exit(1);
  }
  const [{ render }, React, { default: App }, , { client }, { startNotifications }, { takeLock, releaseLock, tuiLockPath }, { resolveDataDir }] =
    await Promise.all([
      import("ink"),
      import("react"),
      import("./app.js"),
      import("./db.js"),
      import("./client.js"),
      import("./notifications.js"),
      import("./daemon.js"),
      import("./storage.js"),
    ]);
  const { getSetting } = await import("./store.js");
  // Tells a background daemon to step aside: the relay allows one socket per account.
  const lock = tuiLockPath(resolveDataDir());
  takeLock(lock);
  process.on("exit", () => releaseLock(lock));

  const enterAltScreen = () => process.stdout.write("\x1b[?1049h");
  const leaveAltScreen = () => process.stdout.write("\x1b[?1049l");
  enterAltScreen();
  // Kitty keyboard protocol in auto mode: terminals that speak it report
  // Shift+Enter distinctly (used as newline); everywhere else Ctrl+J does.
  // Unsupported terminals are untouched after the query timeout.
  const instance = render(React.createElement(App), { kittyKeyboard: { mode: "auto" } });

  const stopNotifications = startNotifications();
  client.start();

  try {
    await instance.waitUntilExit();
  } finally {
    stopNotifications();
    client.stop();
    instance.unmount();
    leaveAltScreen();
    releaseLock(lock);
  }
  if (getSetting("notify_after_close") === "1") {
    try {
      const { spawnDaemon } = await import("./autostart.js");
      if (spawnDaemon()) console.log("yapr is still notifying you about new messages until you log out.");
    } catch (err) {
      process.stderr.write(`could not start background notifications: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}

async function main() {
  const [cmd, sub] = process.argv.slice(2);
  if (cmd === "--version" || cmd === "-v") return void console.log(version());
  if (cmd === "--help" || cmd === "-h") return void process.stdout.write(HELP);
  if (cmd === "add") process.exit(await addCommand(process.argv.slice(3)));
  if (cmd === "daemon") {
    const code = await daemonCommand(sub);
    if (code >= 0) process.exit(code);
    return;
  }
  if (cmd !== undefined) {
    process.stderr.write(`unknown command: ${cmd}\n\n${HELP}`);
    process.exit(2);
  }
  await runTui();
}

main().catch((err) => {
  process.stdout.write("\x1b[?1049l");
  process.stderr.write(String(err instanceof Error ? err.message : err) + "\n");
  process.exit(1);
});
