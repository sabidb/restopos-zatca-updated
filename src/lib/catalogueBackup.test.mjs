import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BACKUP_PENDING_KEY,
  markBackupPending,
  readBackupPending,
  clearBackupPending,
  isBackupVerified,
  backupDecision,
} from "./catalogueBackup.js";

// Tiny in-memory localStorage stand-in.
function fakeLS() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _size: () => m.size,
  };
}

test("mark / read / clear the pending-backup marker", () => {
  const ls = fakeLS();
  assert.equal(readBackupPending(ls), null);
  markBackupPending(ls, { count: 1200, at: "2026-12-11T00:00:00Z" });
  const p = readBackupPending(ls);
  assert.equal(p.count, 1200);
  assert.equal(p.at, "2026-12-11T00:00:00Z");
  clearBackupPending(ls);
  assert.equal(readBackupPending(ls), null);
  assert.equal(ls._size(), 0);
});

test("readBackupPending tolerates corrupt JSON", () => {
  const ls = fakeLS();
  ls.setItem(BACKUP_PENDING_KEY, "{not json");
  assert.equal(readBackupPending(ls), null);
});

test("isBackupVerified: empty local is trivially safe; otherwise cloud must cover local", () => {
  assert.equal(isBackupVerified(0, 0), true);
  assert.equal(isBackupVerified(0, 5), true);
  assert.equal(isBackupVerified(1200, 1200), true);
  assert.equal(isBackupVerified(1200, 1500), true);
  assert.equal(isBackupVerified(1200, 1199), false);
  assert.equal(isBackupVerified(1200, 0), false);
});

test("backupDecision: nothing to back up when local is empty", () => {
  assert.deepEqual(backupDecision({ localCount: 0, online: true }), { action: "skip-empty" });
});

test("backupDecision: offline keeps the work for later", () => {
  assert.deepEqual(
    backupDecision({ localCount: 1200, cloudCount: 0, online: false }),
    { action: "skip-offline" }
  );
});

test("backupDecision: cloud behind local triggers a backup", () => {
  assert.deepEqual(
    backupDecision({ localCount: 1200, cloudCount: 300, online: true }),
    { action: "backup" }
  );
});

test("backupDecision: unknown cloud count triggers a backup (must verify)", () => {
  assert.deepEqual(
    backupDecision({ localCount: 1200, cloudCount: null, online: true }),
    { action: "backup" }
  );
});

test("backupDecision: a verified cloud is already-safe regardless of a stale marker", () => {
  // A verified cloud (holds >= local) short-circuits to already-safe even if a
  // leftover marker is present — the caller then clears that marker.
  assert.deepEqual(
    backupDecision({ localCount: 1200, cloudCount: 1200, pending: { count: 1200 }, online: true }),
    { action: "already-safe" }
  );
  assert.deepEqual(
    backupDecision({ localCount: 1200, cloudCount: 1200, pending: null, online: true }),
    { action: "already-safe" }
  );
});
