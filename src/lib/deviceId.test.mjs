import test from "node:test";
import assert from "node:assert/strict";
import { decidePrefixClaim, applyClaim, rollPrefix, PREFIX_RE, LEASE_MS } from "./deviceId.js";

const T0 = Date.parse("2026-11-28T10:00:00Z");
// deterministic rng so rolled prefixes are predictable in tests
const seqRng = (vals) => { let i = 0; return () => vals[i++ % vals.length]; };

test("rollPrefix always yields a valid 6-char prefix", () => {
  for (let i = 0; i < 50; i++) assert.match(rollPrefix(), PREFIX_RE);
});

test("unclaimed prefix is kept and claimed", () => {
  const d = decidePrefixClaim({}, "ABC123", "ownerA", T0);
  assert.equal(d.action, "kept");
  assert.equal(d.prefix, "ABC123");
  assert.equal(d.claim.owner, "ownerA");
});

test("my own live claim is kept (heartbeat refresh)", () => {
  const reg = { ABC123: { owner: "ownerA", heartbeat: new Date(T0 - 1000).toISOString() } };
  const d = decidePrefixClaim(reg, "ABC123", "ownerA", T0);
  assert.equal(d.action, "kept");
  assert.equal(d.prefix, "ABC123");
});

test("CLONE COLLISION: prefix held by a different LIVE owner forces a re-roll", () => {
  const reg = { ABC123: { owner: "ownerA", heartbeat: new Date(T0 - 1000).toISOString() } };
  // ownerB is a cloned till that inherited ABC123 but has its own runtime nonce
  const d = decidePrefixClaim(reg, "ABC123", "ownerB", T0, { rng: seqRng([0, 0, 0, 0, 0, 0]) });
  assert.equal(d.action, "rerolled");
  assert.notEqual(d.prefix, "ABC123");
  assert.match(d.prefix, PREFIX_RE);
  assert.equal(d.claim.owner, "ownerB");
});

test("two cloned tills end up with DIFFERENT prefixes (no shared ID space)", () => {
  // Till A comes online first, claims ABC123.
  let reg = {};
  const a = decidePrefixClaim(reg, "ABC123", "ownerA", T0);
  reg = applyClaim(reg, a.prefix, a.claim);
  // Till B (byte-copy of A: same stored prefix) comes online while A is live.
  const b = decidePrefixClaim(reg, "ABC123", "ownerB", T0 + 1000, { rng: () => 0.5 });
  reg = applyClaim(reg, b.prefix, b.claim);
  assert.equal(a.prefix, "ABC123");
  assert.notEqual(b.prefix, a.prefix);
  assert.equal(Object.keys(reg).length, 2); // two distinct prefixes registered
});

test("a STALE foreign claim is reclaimed, not re-rolled (retired till frees its prefix)", () => {
  const reg = { ABC123: { owner: "oldOwner", heartbeat: new Date(T0 - LEASE_MS - 1).toISOString() } };
  const d = decidePrefixClaim(reg, "ABC123", "ownerNew", T0);
  assert.equal(d.action, "reclaimed");
  assert.equal(d.prefix, "ABC123");
});

test("missing/invalid local prefix gets a fresh assignment", () => {
  const d = decidePrefixClaim({}, "", "ownerA", T0);
  assert.equal(d.action, "assigned");
  assert.match(d.prefix, PREFIX_RE);
});

test("re-roll avoids a prefix that is itself live in the registry", () => {
  // registry already has a live holder for the first prefix rng would pick
  const reg = {
    ABC123: { owner: "ownerA", heartbeat: new Date(T0).toISOString() },   // my (clone) prefix
    AAAAAA: { owner: "ownerX", heartbeat: new Date(T0).toISOString() },   // first rng pick, taken
  };
  // rng picks all-"A" (AAAAAA) first, then all-"B" (BBBBBB)
  const rng = (() => { let calls = 0; return () => { const v = calls < 6 ? 0 : 0.03; calls++; return v; }; })();
  const d = decidePrefixClaim(reg, "ABC123", "ownerClone", T0, { rng });
  assert.equal(d.action, "rerolled");
  assert.notEqual(d.prefix, "AAAAAA"); // skipped the live one
  assert.notEqual(d.prefix, "ABC123");
  assert.match(d.prefix, PREFIX_RE);
});
