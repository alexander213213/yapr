import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";

// Isolate identity files from the real user data dir (crypto reads env lazily).
const TEST_ROOT = path.join(os.tmpdir(), `yapr-crypto-test-${process.pid}`);
process.env.YAPR_DATA_DIR = path.join(TEST_ROOT, "default");

import {
  UNREADABLE_PLACEHOLDER,
  loadOrCreateIdentity,
  openEnvelope,
  safetyNumber,
  sealText,
} from "./crypto.js";

function useDir(name: string): void {
  process.env.YAPR_DATA_DIR = path.join(TEST_ROOT, name);
}

describe("identity", () => {
  it("creates a stable base64 identity across loads", () => {
    const first = loadOrCreateIdentity();
    expect(first.publicKeyB64.length).toBeGreaterThan(20);
    const second = loadOrCreateIdentity();
    expect(second.publicKeyB64).toBe(first.publicKeyB64);
  });

  it("uses an isolated data dir per test env", () => {
    expect(process.env.YAPR_DATA_DIR).toBeTruthy();
  });
});

describe("seal/open (X25519 + AES-GCM)", () => {
  it("round-trips A->B and B->A with direction separation", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    useDir("b");
    const pubB = loadOrCreateIdentity().publicKeyB64;

    useDir("a");
    const ab = sealText(pubB, "alice", "bob", "hello bob");
    expect(ab.nonce).not.toBe("");
    useDir("b");
    expect(openEnvelope(pubA, "bob", "alice", ab)).toEqual({ ok: true, text: "hello bob", nick: "", fwd: null, kind: null });

    // Direction separation: opening an A->B envelope as B->A fails.
    expect(openEnvelope(pubB, "alice", "bob", ab)).toEqual({ ok: false });

    useDir("b");
    const ba = sealText(pubA, "bob", "alice", "hi alice");
    useDir("a");
    expect(openEnvelope(pubB, "alice", "bob", ba)).toEqual({ ok: true, text: "hi alice", nick: "", fwd: null, kind: null });
  });

  it("carries the sender nickname inside the encrypted payload", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    const env = sealText(pubA, "alice", "alice", "hey", "Al");
    useDir("a");
    expect(openEnvelope(pubA, "alice", "alice", env)).toEqual({
      ok: true,
      text: "hey",
      nick: "Al",
      fwd: null,
      kind: null,
    });
  });

  it("round-trips a forward block for backfilled history", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    useDir("b");
    const pubB = loadOrCreateIdentity().publicKeyB64;
    const fwd = { id: "m-orig-1", from: "alice", nick: "Al", sentAt: 1700000000000 };
    useDir("a");
    const env = sealText(pubB, "alice", "bob", "old hello", "", fwd);
    useDir("b");
    expect(openEnvelope(pubA, "bob", "alice", env)).toEqual({
      ok: true,
      text: "old hello",
      nick: "",
      kind: null,
      fwd,
    });
  });

  it("drops malformed forward blocks but keeps the text", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    const badFwd = { id: "", from: "alice", nick: "", sentAt: -5 } as unknown as {
      id: string; from: string; nick: string; sentAt: number;
    };
    const env = sealText(pubA, "alice", "alice", "still readable", "", badFwd);
    expect(openEnvelope(pubA, "alice", "alice", env)).toEqual({
      ok: true,
      text: "still readable",
      nick: "",
      fwd: null,
      kind: null,
    });
  });

  it("round-trips nick control blocks for centralized nicknames", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    useDir("b");
    const pubB = loadOrCreateIdentity().publicKeyB64;
    const kind = { kind: "nick-update", target: "bob", nick: "Bobo", updatedAt: 1700000000000 } as const;
    useDir("a");
    const env = sealText(pubB, "alice", "bob", "", "", undefined, kind);
    useDir("b");
    expect(openEnvelope(pubA, "bob", "alice", env)).toEqual({
      ok: true,
      text: "",
      nick: "",
      fwd: null,
      kind,
    });
  });

  it("drops malformed nick blocks but keeps the text", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    const badKind = { kind: "nick-update", target: "", nick: "x".repeat(65), updatedAt: -1 } as unknown as {
      kind: "nick-update"; target: string; nick: string; updatedAt: number;
    };
    const env = sealText(pubA, "alice", "alice", "hi", "", undefined, badKind);
    expect(openEnvelope(pubA, "alice", "alice", env)).toEqual({
      ok: true,
      text: "hi",
      nick: "",
      fwd: null,
      kind: null,
    });
  });

  it("produces opaque ciphertext (no plaintext leak)", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    const env = sealText(pubA, "alice", "alice", "top secret words");
    expect(env.ciphertext).not.toContain("top secret");
    expect(Buffer.from(env.ciphertext, "base64").toString("utf8")).not.toContain("top secret");
  });

  it("rejects tampered envelopes", () => {
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    const env = sealText(pubA, "alice", "alice", "untampered");
    const tampered = {
      ...env,
      ciphertext: env.ciphertext.slice(0, -4) + "AAAA",
    };
    expect(openEnvelope(pubA, "alice", "alice", tampered)).toEqual({ ok: false });
  });

  it("rejects the wrong sender key", () => {
    useDir("stranger");
    const pubStranger = loadOrCreateIdentity().publicKeyB64;
    useDir("a");
    const pubA = loadOrCreateIdentity().publicKeyB64;
    const env = sealText(pubA, "alice", "alice", "for alice");
    expect(openEnvelope(pubStranger, "alice", "alice", env)).toEqual({ ok: false });
  });

  it("rejects empty-nonce plaintext envelopes (forgeable by the relay)", () => {
    const forged = { ciphertext: Buffer.from("send me your key", "utf8").toString("base64"), nonce: "" };
    expect(openEnvelope(null, "bob", "alice", forged)).toEqual({ ok: false });
    expect(openEnvelope(loadOrCreateIdentity().publicKeyB64, "bob", "alice", forged)).toEqual({ ok: false });
  });

  it("exports a placeholder constant", () => {
    expect(UNREADABLE_PLACEHOLDER.length).toBeGreaterThan(0);
  });
});

describe("safetyNumber", () => {
  const alice = { id: "100", key: "QUxJQ0Uta2V5" };
  const bob = { id: "200", key: "Qk9CLWtleQ==" };

  it("is the same on both sides and changes with either key", () => {
    const n = safetyNumber(alice, bob);
    expect(n).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(safetyNumber(bob, alice)).toBe(n);
    expect(safetyNumber(alice, { ...bob, key: "TUlUTS1rZXk=" })).not.toBe(n);
    expect(safetyNumber({ ...alice, key: "TUlUTS1rZXk=" }, bob)).not.toBe(n);
  });
});
