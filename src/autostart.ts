import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { daemonLockPath, lockHolder } from "./daemon.js";
import { detectPlatform, type Platform } from "./notify.js";
import { resolveDataDir } from "./storage.js";

/*
 * Starts `yapr daemon` at login, per user, without admin rights:
 * Windows Startup-folder script (a log-on scheduled task needs elevation),
 * macOS LaunchAgent, Linux systemd user unit, Termux:Boot script.
 */

/** Where the launcher goes and what it contains, for one platform. */
export type Launcher = {
  file: string;
  contents: string;
  /** Command that starts it now (and registers it with the OS where needed). */
  start: { cmd: string; args: string[] };
  /** Command that unregisters and stops it, run before the file is removed. */
  stop?: { cmd: string; args: string[] };
};

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launcherFor(
  platform: Platform,
  node: string,
  script: string,
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): Launcher | null {
  switch (platform) {
    case "win32": {
      const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
      const file = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "yapr-daemon.vbs");
      // Window style 0: no console window. "" is a literal quote inside a VBScript string.
      const contents = `CreateObject("WScript.Shell").Run """${node}"" ""${script}"" daemon", 0, False\r\n`;
      return { file, contents, start: { cmd: "wscript.exe", args: [file] } };
    }
    case "darwin": {
      const file = path.join(home, "Library", "LaunchAgents", "dev.yapr.daemon.plist");
      const contents = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.yapr.daemon</string>
  <key>ProgramArguments</key>
  <array><string>${xmlEscape(node)}</string><string>${xmlEscape(script)}</string><string>daemon</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict>
</plist>
`;
      return {
        file,
        contents,
        start: { cmd: "launchctl", args: ["load", "-w", file] },
        stop: { cmd: "launchctl", args: ["unload", "-w", file] },
      };
    }
    case "android": {
      const file = path.join(home, ".termux", "boot", "yapr-daemon.sh");
      const contents = `#!/data/data/com.termux/files/usr/bin/sh\n# Needs the Termux:Boot app.\ntermux-wake-lock\nexec ${shQuote(node)} ${shQuote(script)} daemon\n`;
      return { file, contents, start: { cmd: "sh", args: [file] } };
    }
    case "linux":
    case "freebsd":
    case "openbsd": {
      const file = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd", "user", "yapr-daemon.service");
      const contents = `[Unit]
Description=yapr background notifications

[Service]
ExecStart="${node}" "${script}" daemon
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
      return {
        file,
        contents,
        start: { cmd: "systemctl", args: ["--user", "enable", "--now", "yapr-daemon.service"] },
        stop: { cmd: "systemctl", args: ["--user", "disable", "--now", "yapr-daemon.service"] },
      };
    }
    default:
      return null;
  }
}

const run = (c: { cmd: string; args: string[] }) =>
  new Promise<void>((resolve, reject) =>
    execFile(c.cmd, c.args, { windowsHide: true, timeout: 15_000 }, (err) => (err ? reject(err) : resolve()))
  );

/** The running entry script (dist/index.js once installed). */
function entryScript(): string {
  return path.resolve(process.argv[1] ?? "");
}

function current(): Launcher {
  const script = entryScript();
  if (!script.endsWith(".js")) {
    throw new Error("install the daemon from an installed or built yapr (node dist/index.js), not the tsx dev script");
  }
  const launcher = launcherFor(detectPlatform(), process.execPath, script);
  if (!launcher) throw new Error(`background notifications are not supported on ${process.platform}`);
  return launcher;
}

export function autostartStatus(): { installed: boolean; running: boolean; file: string | null } {
  let file: string | null = null;
  try {
    file = current().file;
  } catch {
    file = null;
  }
  return {
    installed: file !== null && fs.existsSync(file),
    running: lockHolder(daemonLockPath(resolveDataDir())) !== null,
    file,
  };
}

/** Writes the launcher and starts the daemon now, so no re-login is needed. */
export async function installAutostart(): Promise<string> {
  const launcher = current();
  fs.mkdirSync(path.dirname(launcher.file), { recursive: true });
  fs.writeFileSync(launcher.file, launcher.contents, { mode: 0o755 });
  if (launcher.start.cmd === "systemctl") await run({ cmd: "systemctl", args: ["--user", "daemon-reload"] });
  if (launcher.start.cmd === "wscript.exe" || launcher.start.cmd === "sh") {
    // Fire and forget: these launchers keep running (or exec the daemon).
    spawn(launcher.start.cmd, launcher.start.args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else {
    await run(launcher.start);
  }
  return launcher.file;
}

/**
 * Starts the daemon as a detached background process for this login session
 * only. Nothing is registered to run at login. No-op if one already runs.
 */
export function spawnDaemon(): boolean {
  if (lockHolder(daemonLockPath(resolveDataDir())) !== null) return false;
  const script = entryScript();
  // Only a built entry, and none of this process's node flags: inherited flags
  // like -e would re-run the parent's code in the child, which spawns again.
  if (!script.endsWith(".js")) throw new Error("background notifications need an installed or built yapr");
  const child = spawn(process.execPath, [script, "daemon"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return true;
}

/** Unregisters the launcher and stops a running daemon. */
export async function uninstallAutostart(): Promise<void> {
  const launcher = current();
  if (launcher.stop && fs.existsSync(launcher.file)) {
    await run(launcher.stop).catch(() => {}); // already unloaded is fine
  }
  fs.rmSync(launcher.file, { force: true });
  const pid = lockHolder(daemonLockPath(resolveDataDir()));
  if (pid !== null) {
    try {
      process.kill(pid);
    } catch {
      // Exited in the meantime.
    }
  }
}
