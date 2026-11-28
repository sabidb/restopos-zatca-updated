// ═══════════════════════════════════════════════════════════════════
// DEVICE INVOICE-PREFIX LEASE — anti-collision for cloned tills.
//
// Sale IDs and ZATCA invoice numbers are "INV-<prefix>-<vno>". The prefix is
// meant to be unique per device so two tills never mint the same ID. But when a
// second till is provisioned by COPYING/RESTORING the first device's data, it
// inherits the SAME prefix AND the SAME vno counter — so both devices generate
// identical IDs for DIFFERENT sales. The id-keyed cloud merge then collapses
// them (newer wins) and one real sale is silently LOST; ZATCA also sees
// duplicate invoice numbers.
//
// Local state alone cannot distinguish two cloned devices — a byte copy carries
// every localStorage key, including any "device id". The only reliable signal is
// a moment when BOTH devices are online and the cloud sees two live claimants
// for one prefix. So each RUNNING device claims its prefix in a small cloud
// registry with a runtime-only owner nonce (regenerated every app load, never
// persisted, so a clone cannot copy it) and a heartbeat. A device that finds its
// prefix actively held by a DIFFERENT owner re-rolls to a fresh unused prefix.
//
// This module is PURE (no Firestore, no DOM): the caller supplies the current
// registry snapshot, this decides keep / reclaim / re-roll and returns the claim
// to persist. Locked by deviceId.test.mjs.
// ═══════════════════════════════════════════════════════════════════

export const PREFIX_RE = /^[A-Z0-9]{6}$/;
// How long a claim stays "live" without a heartbeat. A device refreshes its
// heartbeat well inside this window; past it, the prefix is considered free so a
// retired/offline till does not block its prefix forever.
export const LEASE_MS = 10 * 60 * 1000; // 10 minutes

/** A fresh 6-char uppercase alphanumeric prefix. `rng` defaults to Math.random. */
export function rollPrefix(rng = Math.random) {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += ALPHABET[Math.floor(rng() * ALPHABET.length)];
  return out;
}

/** A runtime-only owner nonce. NEVER persist it — regenerating per app load is
 *  exactly what lets a cloned device be told apart from the original. */
export function newOwnerNonce(rng = Math.random) {
  return (
    (globalThis.crypto && globalThis.crypto.randomUUID && globalThis.crypto.randomUUID()) ||
    "own-" + Date.now().toString(36) + "-" + Math.floor(rng() * 1e9).toString(36)
  );
}

const claimIsLive = (entry, now, leaseMs) =>
  !!entry && Number.isFinite(Date.parse(entry.heartbeat || "")) && now - Date.parse(entry.heartbeat) < leaseMs;

/**
 * Decide whether this device keeps its prefix or must re-roll, given the cloud
 * registry snapshot. Pure — returns the decision; the caller writes claim back.
 *
 * @param registry  { [prefix]: { owner, heartbeat } } current cloud claims
 * @param myPrefix  this device's current prefix (may be invalid/empty)
 * @param myOwner   this device's runtime owner nonce (from newOwnerNonce)
 * @param now       epoch ms (Date.now())
 * @param opts      { leaseMs = LEASE_MS, rng = Math.random }
 * @returns { prefix, action: "kept"|"reclaimed"|"rerolled"|"assigned", claim:{owner,heartbeat} }
 *          action: kept = unchanged & already mine/unclaimed; reclaimed = a stale
 *          foreign lease taken over; rerolled = clone collision, new prefix issued;
 *          assigned = had no valid prefix, got a fresh one.
 */
export function decidePrefixClaim(registry = {}, myPrefix, myOwner, now = Date.now(), opts = {}) {
  const leaseMs = opts.leaseMs || LEASE_MS;
  const rng = opts.rng || Math.random;
  const reg = registry && typeof registry === "object" ? registry : {};
  const stamp = () => ({ owner: myOwner, heartbeat: new Date(now).toISOString() });

  const valid = typeof myPrefix === "string" && PREFIX_RE.test(myPrefix);
  if (valid) {
    const entry = reg[myPrefix];
    const live = claimIsLive(entry, now, leaseMs);
    if (!entry || entry.owner === myOwner) return { prefix: myPrefix, action: "kept", claim: stamp() };
    if (!live) return { prefix: myPrefix, action: "reclaimed", claim: stamp() }; // owner gone/stale
    // Actively held by a different live owner → this device is a clone. Re-roll.
  }
  // Need a brand-new prefix not currently live in the registry.
  let p, guard = 0;
  do { p = rollPrefix(rng); guard++; } while (claimIsLive(reg[p], now, leaseMs) && guard < 1000);
  return { prefix: p, action: valid ? "rerolled" : "assigned", claim: stamp() };
}

/** Apply a decision to a registry snapshot (pure) — what the caller persists. */
export function applyClaim(registry = {}, prefix, claim) {
  return { ...(registry || {}), [prefix]: { owner: claim.owner, heartbeat: claim.heartbeat } };
}
