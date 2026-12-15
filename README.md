# yapr

End-to-end encrypted chat in your terminal. No browser, no Electron, no phone number.

<!-- TODO: demo GIF (record with vhs: https://github.com/charmbracelet/vhs) -->

The relay ([yapr-server](https://github.com/alexander213213/yapr-server)) only ever
sees sealed envelopes: it routes them and holds them while you're offline, but it
can't read them. [How the encryption works, and its limits](https://yapr-site.vercel.app/security).

## Try it

Needs Node.js 22 or newer.

```bash
npx @sprunkzzz/yapr            # run once without installing
npm install -g @sprunkzzz/yapr # or install it, then run `yapr`
```

The first launch creates your account and an encryption key on your device. No
sign-up, no email. It connects to the public staging relay out of the box.

## Your first message in 30 seconds

1. Run `yapr`. Your ID is in the header; send it to a friend.
2. Add each other from any shell:

   ```bash
   yapr add 123456789012 Alice
   ```

   It prints the exact line your friend runs to add you back.
3. Open `yapr`, press `c` for Contacts, pick Alice, press `Enter`, type, press `Enter`.

Then compare **safety numbers** once (press `i` in the chat), in person or on a
call, so you know nobody in between swapped a key. See [Contacts and keys](#contacts-and-keys).

## Features

- **End-to-end encrypted**: X25519 + AES-256-GCM per message, Node's standard
  library only. The relay's TLS key is pinned, and safety numbers catch swapped keys.
- **Reliable like SMS**: an outbox that resends until delivered, offline inbox
  replay, and receipts (`…` sending, `✓` sent, `✓✓` read).
- **Group chats** of up to 50, sealed per member, with shared nicknames and history
  that backfills for people who join later.
- **Notifications**, including while yapr is closed (`yapr daemon install`).
- **Themes**: twelve, including `nord`, `gruvbox`, `dracula` and a high-contrast one.
- **Your data stays local**: SQLite in your OS data dir, kept across updates.

## Keys

`Tab` moves between panes, `Enter` sends, `Ctrl+J` adds a newline, `c` contacts,
`g` new group, `i` details, `s` settings, `q` quits. Shortcuts stand down while
you type. Every key is in the [manual](https://yapr-site.vercel.app/manual).

## Formatting and themes

Mark emphasis inline — it travels inside your encrypted text and renders in each
reader's own theme, so everyone agrees on *what* is emphasized:

- `$C1[...]`, `$C2[...]`, `$C3[...]` — three emphasis levels (strongest first)
- `**bold**`, `` `code` `` — a lone `*` needs no escape; `\` escapes `$`, `*`, backtick
- Unclosed markers render literally; no nesting in this version

Pick a theme in Settings → Theme picker, with a live preview of each
(`moss`, `amber`, `ocean`, `mono`, `plum`, `ember`, `slate`, `contrast`,
`monokai`, `dracula`, `nord`, `gruvbox`). Every theme keeps the
emphasis ramp ordered brightest-first, so `$C1` always outshines `$C3`.

## Contacts and keys
The sidebar holds **open chats**; **Contacts** (`c`) holds everyone. There you can start
a chat, rename, delete, or add by ID. Add contacts by their server user ID with any
alias you like (IDs can't be renamed later — they anchor history; aliases can).
From the shell, `yapr add <id> <name>` does the same and prints the line your friend
runs to add you back.
Unknown senders appear automatically so replies just work. Public keys are fetched
from the server directory on demand and cached locally; if a message can't be
decrypted you see `[encrypted message — update yapr to read it]` instead of garbage.

**Verify keys.** The server hands out public keys, so a malicious relay could swap
one. Each DM's details pane (`i`) shows a 30-digit **safety number**; it is the
same on both phones only if neither key was swapped. Compare it in person or by
voice. If a contact's key ever changes, yapr shows a persistent warning until you
compare again and choose **Mark key as verified** in their details pane.

Your **nickname** and reveal toggles (Settings, `s`) travel inside your encrypted
envelopes — never visible to the server. The group default applies everywhere unless
you set a per-group override; DMs include it only if you enable that toggle.
A DM newcomer's advertised name is adopted as their contact alias while none is
saved (your renames always win). Anyone can claim any name, so treat adopted
aliases as unverified — rename anyone you need to trust.

## Group chats

Create with `g`: name it, pick members (rapid `Enter`-to-add, type to filter,
`Ctrl+A` adds a raw user ID without needing them as a contact, `Tab` creates
with the selection). Each message is sealed separately per member — the server
only routes opaque blobs. The creator admins: adding/removing members, renaming.
A departing admin with company first chooses an heir (nickname record transfers
with the crown); otherwise leaving passes admin to the longest-tenured member.
The last one out dissolves the group.

- **Details (`i`)**: info, member list, nicknames, leave.
- **Nicknames (shared record)**: editing any row applies instantly on your
  screen and proposes the name to the admin, who merges last-write-wins and
  pushes it to everyone — no prompts anywhere. Rows show `(local)` only for
  your personal overrides, which always win locally and never propagate.
  Blank clears, names cap at 16 visible characters, and your envelope-advertised
  nickname seeds newcomers who have no record yet. A departing admin with
  company must first choose an heir (the nickname record transfers with the
  crown); if an admin vanishes instead, the heir starts empty and names rebuild
  through normal edits — display falls back exactly as before. Both sides need
  the update for sharing; older clients keep local-only nicknames.
- **History for newcomers**: automatic and silent. When you join a group with no
  local history, your client asks for the missing window; the server relays to
  the oldest online member, whose client re-sends those rows re-encrypted for
  you with their original authors and timestamps. They file in place — no new
  messages, no unread bump, one quiet `Loaded N older messages` line. Deep gaps
  walk forward automatically (up to 100 rows per group). Both sides need the
  update; older clients fall back to the previous manual behavior.
- **Removed members** keep whatever is already on their device — like any messenger,
  leaving removes future messages, not the past.

## Notifications

New messages raise a system notification, except for the chat on screen while yapr's
terminal has focus (terminals that don't report focus fall back to "you typed in the last
minute"). A burst (e.g. an offline inbox replay) collapses into one.

**While yapr is closed:** turn on *Notify while yapr is closed* in Settings, or run
`yapr daemon install`. It starts a small background process at login (Windows Startup
folder, macOS LaunchAgent, Linux systemd user unit, Termux:Boot) that shows "New message
from Alice" so you know to open yapr. It never decrypts, acks or stores anything, so
every message still arrives in yapr as usual, and it steps aside while yapr is open.
`yapr daemon status` / `yapr daemon uninstall` check or remove it.

On managed work machines, endpoint security (e.g. CrowdStrike) may block programs that
start at login. Use *Keep notifying after I close yapr* instead: when you quit, yapr
leaves the same notifier running until you log out, and registers nothing with the OS.
If that is blocked too, ask your IT team rather than working around it.

All of these, plus message-text preview (off by default, so text stays out of the OS
notification history), are toggles in Settings (`s`).

| OS | Uses | Setup |
|---|---|---|
| Windows | built-in toasts via `powershell.exe` | none (shown as "Windows PowerShell") |
| macOS | `osascript` | none; allow your terminal in System Settings → Notifications |
| Linux / BSD | `notify-send` | `libnotify-bin` (Debian/Ubuntu) or `libnotify` |
| Android (Termux) | `termux-notification` | install the Termux:API app, then `pkg install termux-api` |

If the notifier is missing or fails, yapr rings the terminal bell instead.

## Troubleshooting

- `yapr needs an interactive terminal` — run in a real terminal, not a pipe.
- Stuck `○` offline — check `HOST`/`PORT` (packaged default is staging; a stale
  override points at nothing) and that the server is up. TLS failures (wrong CA,
  expired cert, a custom self-signed relay without `YAPR_CA_FILE`) also present as
  offline. `relay key does not match the pinned key` means the staging connection
  was intercepted or the relay changed its key: update yapr, and don't bypass it.
- `UPGRADE_REQUIRED` toast — client/server protocol mismatch; upgrade both.
- `Alias already taken` / `ID already exists` — pick another alias; IDs are unique.
- Lost `identity.key` (see below) means new messages from others can't be decrypted —
  back it up.

## Data and files

| Location | Contents |
|---|---|
| Linux `~/.local/share/yapr`, macOS `~/Library/Application Support/yapr`, Windows `%APPDATA%/yapr` (or `$YAPR_DATA_DIR`) | `yapr.db` (history, contacts, key cache), `identity.key` (device private key, `0600`), `reclaim.token` (server-sealed account-recovery token, `0600`) |

`identity.key` is the crown jewel: anyone holding it can read your incoming history.
Back it up encrypted, never share it. Deleting the data dir logs you out and orphans
readable history (re-registering creates a new account).

## Account recovery

If the server loses its database, you don't fork to a new account: the client
silently reclaims your previous user id using `reclaim.token`, then logs in
normally — contacts and history on other devices resolve again because ids
anchor both. No prompts, no manual steps.

Rules worth knowing:

- The token is password-equivalent: whoever holds it can claim your id on a
  fresh server. Back it up encrypted, alongside `identity.key`.
- Recovery only works when the id is absent server-side. It never resets a
  live account, and the client never auto-registers a new id while a token
  exists — a failed recovery shows a persistent `account recovery failed …
  contact operator` line instead of silently forking your identity.
- Group memberships are not restored (a stale token must not re-admit a
  removed member); ask a group admin to re-add you. Messages in flight when
  the data was lost stay lost.

## Development

```bash
npm ci
cp .env.example .env   # dev scripts need a .env file present
npm run dev            # tsx + TUI
```

`npm run build` then `npm start` runs the compiled client; `npm link` puts it on your
PATH as `yapr`. `npm run db:seed` appends 60 fake messages for UI testing.
`npm run typecheck` and `npm test` check everything.

| Variable | Default | Purpose |
|---|---|---|
| `HOST` / `PORT` | staging relay | Server endpoint (TLS only) |
| `YAPR_CA_FILE` | none | Verify the server against this CA/cert (for self-signed relays you run) |
| `YAPR_INSECURE` | none | `1` skips TLS verification entirely. Local dev only |
| `YAPR_DATA_DIR` | OS data dir | Override for the database + identity key |

TLS is always verified unless you set `YAPR_INSECURE=1`. The staging relay has no
domain yet, so the client pins its public key (SHA-256) instead of trusting a CA,
and drops the connection before signing in if the key doesn't match. Any other
`HOST` is checked against your system's CAs, or against `YAPR_CA_FILE` if set.
Run one client per user at a time: the relay allows one session per account, so a
second client signs the first out (`UNAUTH: signed in from another device`).

## License

ISC
