// Which cart line a change just touched, so the till can bring it into view.
// Compares carts rather than hooking each "add" button, so scanning, tapping,
// weighing and quantity keys are all covered. Returns an index, or -1 when
// nothing was added (removals, price edits, an untouched cart).
export function touchedLine(prev = [], next = []) {
  if (next.length > prev.length) return next.length - 1;
  if (next.length < prev.length) return -1;
  return next.findIndex((line, i) => line !== prev[i] && line.id === prev[i].id && line.qty > prev[i].qty);
}
