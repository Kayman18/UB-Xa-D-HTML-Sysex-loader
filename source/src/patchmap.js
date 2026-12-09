// Where each control lives inside a patch the synth sends back.
// The manual doesn't document the patch's byte layout, so the editor learns it from the
// synth itself: set a control to two values, read the patch after each, and see which
// bytes moved. Values are stored little-endian (the person's own app reads the filter
// cutoff as raw[54] | raw[55] << 8).
//
// Entry kinds:
//   lin   a number field: editor value = linear map of the stored value (two points)
//   bit   a switch stored as one bit
//   eq    a switch stored as a whole byte (on when it equals onVal)
//   combo one field shared by several switches (decoded with COMBOS)

export function readField(raw, at, width) {
  return width === 2 ? raw[at] | (raw[at + 1] << 8) : raw[at];
}

export function diffIndices(a, b, ignore = new Set()) {
  const out = [];
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i] && !ignore.has(i)) out.push(i);
  return out;
}

// x1/x2: the two editor values that were sent; raw1/raw2: the patch read after each.
export function deriveEntry(c, x1, raw1, x2, raw2, ignore) {
  const idx = diffIndices(raw1, raw2, ignore);
  if (!idx.length) return null;
  const at = idx[0];
  if (c.type === 'switch') {
    const xor = raw1[at] ^ raw2[at];
    if (xor && (xor & (xor - 1)) === 0) return { id: c.id, kind: 'bit', at, mask: xor, onSet: (raw2[at] & xor) !== 0 };
    return { id: c.id, kind: 'eq', at, onVal: raw2[at] };
  }
  const width = idx.includes(at + 1) ? 2 : 1;
  const y1 = readField(raw1, at, width);
  const y2 = readField(raw2, at, width);
  if (y1 === y2) return null;
  return { id: c.id, kind: 'lin', at, width, x1, y1, x2, y2 };
}

export function deriveCombo(key, raw1, raw2, ignore) {
  const idx = diffIndices(raw1, raw2, ignore);
  if (!idx.length) return null;
  const at = idx[0];
  const width = idx.includes(at + 1) ? 2 : 1;
  const y1 = readField(raw1, at, width);
  const y2 = readField(raw2, at, width);
  if (y1 === y2) return null;
  return { key, kind: 'combo', at, width, x1: 0, y1, x2: 1, y2 };
}

const lin = (e, raw) => e.x1 + ((readField(raw, e.at, e.width) - e.y1) * (e.x2 - e.x1)) / (e.y2 - e.y1);

// Returns [[id, value 0-127], …] for one entry (combos may give several).
export function valuesFromEntry(e, raw, { combos, byId, optionToValue, valueToOption }) {
  if (e.at >= raw.length) return [];
  if (e.kind === 'bit') return [[e.id, ((raw[e.at] & e.mask) !== 0) === e.onSet ? 127 : 0]];
  if (e.kind === 'eq') return [[e.id, raw[e.at] === e.onVal ? 127 : 0]];
  if (e.kind === 'combo') {
    const v = Math.round(lin(e, raw));
    return Object.entries(combos[e.key]?.decode(v) || {});
  }
  const c = byId[e.id];
  if (!c) return [];
  if (c.type === 'select') {
    // the test values were option positions sent as 0-127; map back through positions
    const n = c.options.length;
    const p1 = valueToOption(e.x1, n);
    const p2 = valueToOption(e.x2, n);
    const y = readField(raw, e.at, e.width);
    const pos = Math.round(p1 + ((y - e.y1) * (p2 - p1)) / (e.y2 - e.y1));
    return [[e.id, optionToValue(Math.max(0, Math.min(n - 1, pos)), n)]];
  }
  return [[e.id, Math.max(0, Math.min(127, Math.round(lin(e, raw))))]];
}
