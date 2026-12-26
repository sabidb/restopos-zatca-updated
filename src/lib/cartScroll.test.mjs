import { test } from "node:test";
import assert from "node:assert/strict";
import { touchedLine } from "./cartScroll.js";

const cart = (...qty) => qty.map((q, id) => ({ id, qty: q }));

test("a new line is the last one", () => assert.equal(touchedLine(cart(1, 1), cart(1, 1, 1)), 2));
test("re-scanning an item points at its existing line", () => assert.equal(touchedLine(cart(1, 1, 1), cart(1, 2, 1)), 1));
test("removing, reducing and doing nothing do not scroll", () => {
  assert.equal(touchedLine(cart(1, 1), cart(1)), -1);
  assert.equal(touchedLine(cart(1, 2), cart(1, 1)), -1);
  const same = cart(1, 1);
  assert.equal(touchedLine(same, same), -1);
  assert.equal(touchedLine([], []), -1);
});
