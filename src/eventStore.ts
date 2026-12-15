import { EventEmitter } from "node:events";
import type { MessageRow } from "./types.js";
import type {
  ErrorFrame,
  ReadReceiptFrame,
  ServerAckFrame,
} from "./protocol.js";

/** Typed UI/transport bus. Replaces the stringly-typed global emitter. */
export type BusEvents = {
  /** UI intent: user submitted plaintext for a peer (handled by the outbox sender). */
  send_message: [text: string];
  /** Server accepted a send (mark sent). */
  send_ack: [msg: ServerAckFrame];
  /** Decoded inbound message (append to thread). */
  incoming_message: [msg: MessageRow];
  /** Unknown sender auto-added (refresh sidebar). */
  new_contact: [];
  /** Sidebar membership changed (open/close/delete). */
  chats_changed: [];
  /** Session identified (outbox flush done elsewhere; UI refresh). */
  identified: [];
  /** Transport state for the header. */
  connection: [online: boolean];
  /** Reconnect scheduled (surfaced persistently until a connection succeeds). */
  connection_notice: [msg: { attempt: number; reason: string; delayMs: number }];
  /** Sender-side read notification (mark read). */
  read_receipt: [msg: ReadReceiptFrame];
  /** Group membership snapshot changed (refresh group UI). */
  groups_changed: [];
  /** Shared nickname record changed (refresh nicks UI + thread headers). */
  nicks_changed: [];
  /** A backfill round landed (quiet thread refresh notice, not a toast). */
  history_sync: [msg: { groupId: string; count: number }];
  /** Backfill round requested (waiting) vs gap settled (quiet). Held in the
   *  header like the reclaim notice — a parked gap must never look idle. */
  history_sync_state: [msg: { groupId: string; waiting: boolean }];
  /** Silent account-recovery outcome (persistent status line, not a toast). */
  reclaim_status: [msg: { ok: boolean; message: string }];
  /** Signed out because this account identified elsewhere; auto-reconnect is
   *  off (it would kick the other device back). Persistent notice. */
  session_kicked: [];
  /** A peer's public key changed, or one was re-verified (persistent warning). */
  key_changed: [];
  /** Coded server error (log/toast; connection stays up). */
  server_error: [msg: ErrorFrame];
};

type Handler<T extends unknown[]> = (...args: T) => void;

class TypedBus {
  private ee = new EventEmitter();

  on<K extends keyof BusEvents>(event: K, handler: Handler<BusEvents[K]>): void {
    this.ee.on(event, handler as (...args: unknown[]) => void);
  }

  off<K extends keyof BusEvents>(event: K, handler: Handler<BusEvents[K]>): void {
    this.ee.off(event, handler as (...args: unknown[]) => void);
  }

  emit<K extends keyof BusEvents>(event: K, ...args: BusEvents[K]): void {
    this.ee.emit(event, ...args);
  }
}

export const socketBus = new TypedBus();
