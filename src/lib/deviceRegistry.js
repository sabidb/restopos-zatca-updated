// ═══════════════════════════════════════════════════════════════════
// DEVICE REGISTRY (cloud wiring) — claims/heartbeats a device invoice prefix in
// Firestore so two tills can never share one. The decision is the pure
// decidePrefixClaim() in deviceId.js; this module just runs it inside a
// Firestore transaction against client_data/{licenseKey}.device_prefixes.
//
// Firestore handles are injected (same pattern as catalogueCloud/sync) so this
// file has no direct firebase import and stays emulator- and unit-testable.
// ═══════════════════════════════════════════════════════════════════
import { decidePrefixClaim, applyClaim, newOwnerNonce, LEASE_MS } from "./deviceId.js";

let _db = null, _doc = null, _runTransaction = null;
export function initDeviceRegistry({ db, doc, runTransaction }) {
  _db = db; _doc = doc; _runTransaction = runTransaction;
}
export function isDeviceRegistryReady() { return !!(_db && _doc && _runTransaction); }

const REG_FIELD = "device_prefixes";

/**
 * Claim (or re-roll) this device's invoice prefix in the cloud registry, atomically.
 * Returns { prefix, action, claim } — `prefix` is the prefix this device must use
 * going forward. Safe no-op (action:"skipped") when offline / handles missing.
 *
 * @param licenseKey     tenant key (client_data doc id)
 * @param currentPrefix  this device's stored prefix (may be "" / invalid)
 * @param ownerNonce     runtime-only nonce (newOwnerNonce()); NEVER persisted
 * @param now            epoch ms
 * @param opts           { leaseMs }
 */
export async function claimDevicePrefix(licenseKey, currentPrefix, ownerNonce, now = Date.now(), opts = {}) {
  if (!isDeviceRegistryReady() || !licenseKey || !ownerNonce) {
    return { prefix: currentPrefix, action: "skipped", claim: null };
  }
  const ref = _doc(_db, "client_data", String(licenseKey));
  const leaseMs = opts.leaseMs || LEASE_MS;
  let decision;
  await _runTransaction(_db, async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists() ? snap.data() : null;
    const registry = (data && data[REG_FIELD] && typeof data[REG_FIELD] === "object") ? data[REG_FIELD] : {};
    decision = decidePrefixClaim(registry, currentPrefix, ownerNonce, now, { leaseMs });
    const nextReg = applyClaim(registry, decision.prefix, decision.claim);
    tx.set(ref, { [REG_FIELD]: nextReg, [`${REG_FIELD}_updatedAt`]: new Date(now).toISOString(), licenseKey: String(licenseKey) }, { merge: true });
  });
  return decision;
}

/** Refresh this device's heartbeat so its prefix stays leased. Same transaction
 *  as claim (re-running decide keeps a prefix that is still ours). */
export async function heartbeatDevicePrefix(licenseKey, prefix, ownerNonce, now = Date.now(), opts = {}) {
  return claimDevicePrefix(licenseKey, prefix, ownerNonce, now, opts);
}

export { newOwnerNonce };
