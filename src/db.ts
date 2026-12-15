import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { dbPathFor, ensureDataDir } from "./storage.js";

const SCHEMA_VERSION = 5;

// Tests must isolate storage explicitly: static imports evaluate before any
// test-body env assignment, so an unset dir under Vitest would silently open
// the REAL user database (this exact leak happened once — never again).
if (process.env.VITEST && !process.env.YAPR_DATA_DIR) {
  throw new Error("refusing to open the user database under Vitest without YAPR_DATA_DIR");
}

const dataDir = ensureDataDir();
const dbPath = dbPathFor(dataDir);
const isNewFile = !fs.existsSync(dbPath);

const db = new DatabaseSync(dbPath);

if (isNewFile) {
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {
    // Windows / read-only FS: best effort only.
  }
}

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
`);

// Probe BEFORE the baseline block creates anything: a database that already
// holds a messages table but no schema_version predates versioning (v0, the
// legacy package-dir DB). It must enter the chain at v1, not be stamped
// current — stamping skipped every migration and crashed on group_id.
const tableExists = (name: string): boolean =>
  db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !==
  undefined;
const preVersioned = tableExists("messages") && !tableExists("schema_version");

db.exec(`
  CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY
  );

  CREATE TABLE IF NOT EXISTS session (
    user_id TEXT PRIMARY KEY,
    secret TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    peer_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    client_message_id TEXT,
    message_id TEXT,
    group_id TEXT,
    sender_nick TEXT,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'received')),
    UNIQUE (client_message_id),
    UNIQUE (message_id)
  );

  CREATE TABLE IF NOT EXISTS contacts (
    peer_id TEXT PRIMARY KEY,
    alias TEXT COLLATE BINARY UNIQUE,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
  );

  CREATE TABLE IF NOT EXISTS peers (
    user_id TEXT PRIMARY KEY,
    pubkey TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
  );

  CREATE TABLE IF NOT EXISTS open_chats (
    peer_id TEXT PRIMARY KEY,
    opened_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS groups (
    group_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
  );

  CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    joined_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (group_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS member_nicks (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    nick TEXT NOT NULL,
    PRIMARY KEY (group_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS shared_nicks (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    nick TEXT,
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (group_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS message_reads (
    message_id TEXT NOT NULL,
    reader_id TEXT NOT NULL,
    read_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (message_id, reader_id)
  );

  CREATE TABLE IF NOT EXISTS open_chats (
    peer_id TEXT PRIMARY KEY,
    opened_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Peers whose public key changed and has not been re-verified. Additive,
  -- so no schema bump: older clients ignore the table instead of refusing the db.
  CREATE TABLE IF NOT EXISTS key_changes (
    user_id TEXT PRIMARY KEY,
    changed_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_peer_time
  ON messages (peer_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_messages_status
  ON messages (status);

  CREATE INDEX IF NOT EXISTS idx_contacts_peer
  ON contacts (peer_id);
`);

const row = db
  .prepare(`SELECT version FROM schema_version ORDER BY version DESC LIMIT 1`)
  .get() as { version: number } | undefined;
let version: number;
if (!row) {
  // v0 shares v1's columns (only the status CHECK is narrower), so the v1->v2
  // rebuild below carries it forward unchanged.
  version = preVersioned ? 1 : SCHEMA_VERSION;
  db.prepare(`INSERT INTO schema_version (version) VALUES (?)`).run(version);
} else {
  version = row.version;
}

if (version === 1) {
  // v1 -> v2: extended statuses + peers key cache. CHECK constraints can't be
  // altered, so the messages table is rebuilt (same columns, wider CHECK).
  db.exec(`ALTER TABLE messages RENAME TO messages_v1`);
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      peer_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
      client_message_id TEXT,
      message_id TEXT,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
      status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'received')),
      UNIQUE (client_message_id),
      UNIQUE (message_id)
    )
  `);
  db.exec(`
    INSERT INTO messages (id, peer_id, direction, client_message_id, message_id, text, created_at, status)
    SELECT id, peer_id, direction, client_message_id, message_id, text, created_at, status
    FROM messages_v1
  `);
  db.exec(`DROP TABLE messages_v1`);
  // Indexes were dropped with the old table; recreate them.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_peer_time ON messages (peer_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_status ON messages (status);
    CREATE INDEX IF NOT EXISTS idx_contacts_peer ON contacts (peer_id);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS peers (
      user_id TEXT PRIMARY KEY,
      pubkey TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
    )
  `);
  db.prepare(`UPDATE schema_version SET version = ?`).run(2);
  version = 2;
}

if (version === 2) {
  // v2 -> v3: open chats (sidebar membership separate from contacts) plus
  // local settings (nickname, reveal toggles, theme). Pure additions.
  db.exec(`
    CREATE TABLE IF NOT EXISTS open_chats (
      peer_id TEXT PRIMARY KEY,
      opened_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Existing contacts with threads become open chats (preserve current UX).
  db.exec(`
    INSERT OR IGNORE INTO open_chats (peer_id, opened_at)
    SELECT DISTINCT peer_id, MIN(created_at) FROM messages GROUP BY peer_id
  `);
  db.prepare(`UPDATE schema_version SET version = ?`).run(3);
  version = 3;
}

if (version === 3) {
  // v3 -> v4: group thread filing. Pure additions: the new cache tables come
  // from the baseline block above; only the messages columns need migrating.
  const cols = db.prepare(`PRAGMA table_info(messages)`).all() as { name: string }[];
  if (!cols.some((c) => c.name === "group_id")) {
    db.exec(`ALTER TABLE messages ADD COLUMN group_id TEXT`);
  }
  if (!cols.some((c) => c.name === "sender_nick")) {
    db.exec(`ALTER TABLE messages ADD COLUMN sender_nick TEXT`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_group ON messages (group_id, created_at);
  `);
  // Step to 4, not current: v4->v5 (nick adoption) must still run.
  db.prepare(`UPDATE schema_version SET version = ?`).run(4);
  version = 4;
}

if (version === 4) {
  // v4 -> v5: adopt advertised DM nicks as aliases for alias-less contacts,
  // so threads that already hold sender_nick rows show names, not bare ids.
  // Blank-only adoption; a nick already taken by another alias stays blank.
  const candidates = db
    .prepare(
      `
    SELECT c.peer_id AS peer, (
      SELECT m.sender_nick FROM messages m
      WHERE m.peer_id = c.peer_id
        AND m.sender_nick IS NOT NULL AND TRIM(m.sender_nick) <> ''
      ORDER BY m.created_at DESC, m.id DESC LIMIT 1
    ) AS nick
    FROM contacts c
    WHERE c.alias IS NULL OR TRIM(c.alias) = ''
  `
    )
    .all() as { peer: string; nick: string | null }[];
  const aliasTakenStmt = db.prepare(`SELECT 1 FROM contacts WHERE alias = ?`);
  const setAliasStmt = db.prepare(`UPDATE contacts SET alias = ? WHERE peer_id = ?`);
  for (const { peer, nick } of candidates) {
    if (!nick) continue;
    if (aliasTakenStmt.get(nick.trim())) continue;
    setAliasStmt.run(nick.trim(), peer);
  }
  db.prepare(`UPDATE schema_version SET version = ?`).run(SCHEMA_VERSION);
  version = SCHEMA_VERSION;
}

if (version !== SCHEMA_VERSION) {
  throw new Error(
    `Unsupported schema version ${version} (expected ${SCHEMA_VERSION}). Refusing to open ${dbPath}.`
  );
}

// Indexes last: baseline tables may predate columns the indexes reference
// (migrations above bring them current first).
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_messages_group ON messages (group_id, created_at);
`);

console.log(`using data dir ${dataDir}`);

export default db;
