// ═══════════════════════════════════════════════════════════════════
// CATALOGUE BACKUP — durability layer for the product catalogue.
//
// A large catalogue cannot live in the 350 KB client_data blob (Firestore caps
// the whole document at 1 MiB), so its only reliable cloud home is the
// per-product `catalogue` subcollection. The old import path made ONE
// best-effort backfill attempt and gave up silently if the till was offline or
// not yet authed — so an imported catalogue could stay local-only and vanish on
// a reinstall / new till.
//
// This module makes backup durable WITHOUT touching Firestore directly (pure +
// testable): it records a "backup pending" marker in localStorage after an
// import and only clears it once the cloud subcollection has been VERIFIED to
// hold at least as many products as the device. The app retries the marker on
// boot, on reconnect, and on a timer until it verifies.
// ═══════════════════════════════════════════════════════════════════

export const BACKUP_PENDING_KEY = "restopos_catalogue_backup_pending";

/** Record that the local catalogue needs backing up to the cloud subcollection. */
export function markBackupPending(ls, { count, at } = {}) {
  if (!ls) return;
  try {
    ls.setItem(
      BACKUP_PENDING_KEY,
      JSON.stringify({ count: Number(count) || 0, at: at || new Date().toISOString() })
    );
  } catch (_) { /* storage full / unavailable — a boot retry re-marks it */ }
}

/** Read the pending-backup marker, or null if none. */
export function readBackupPending(ls) {
  if (!ls) return null;
  try {
    const raw = ls.getItem(BACKUP_PENDING_KEY);
    if (raw == null) return null;
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : null;
  } catch (_) { return null; }
}

/** Clear the pending-backup marker (call only after the cloud copy is verified). */
export function clearBackupPending(ls) {
  if (!ls) return;
  try { ls.removeItem(BACKUP_PENDING_KEY); } catch (_) { /* ignore */ }
}

/**
 * True when the cloud subcollection is known to hold the whole local catalogue.
 * An empty local catalogue is trivially "backed up" (nothing to lose). Otherwise
 * the cloud must hold at least as many products as the device.
 */
export function isBackupVerified(localCount, cloudCount) {
  const l = Number(localCount) || 0;
  const c = Number(cloudCount) || 0;
  if (l <= 0) return true;
  return c >= l;
}

/**
 * Decide what the durability layer should do right now. Pure — the caller feeds
 * in the facts and performs the side effect.
 *   - "skip-empty"    → nothing to back up; clear any marker.
 *   - "skip-offline"  → cannot reach the cloud; keep the marker for later.
 *   - "backup"        → attempt the backfill (cloud is behind local, or a marker
 *                       is pending and unverified).
 *   - "already-safe"  → cloud already holds the whole catalogue; clear the marker.
 *
 * @param {{localCount:number, cloudCount:number|null, pending:object|null, online:boolean}} facts
 *   cloudCount is null when the cloud count is not known yet (not loaded).
 */
export function backupDecision({ localCount, cloudCount = null, pending = null, online = true } = {}) {
  const l = Number(localCount) || 0;
  if (l <= 0) return { action: "skip-empty" };
  if (!online) return { action: "skip-offline" };
  if (cloudCount != null && isBackupVerified(l, cloudCount)) return { action: "already-safe" };
  // Cloud is behind local, cloud count unknown, or a prior attempt is still pending.
  if (cloudCount == null || !isBackupVerified(l, cloudCount) || pending != null) {
    return { action: "backup" };
  }
  return { action: "already-safe" };
}
