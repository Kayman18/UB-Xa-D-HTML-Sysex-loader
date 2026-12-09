// Reading patch names out of a bank dump the UB-Xa D sends from its own menu
// (Shift + Compare › Sysex Data Dump › Bank A/B/C/D).
//
// The manual doesn't publish the dump's byte layout, so this doesn't rely on one:
// a bank holds 128 patches with a name of up to 16 letters each. The dump is split into
// 128 equal records (or one record per message when the synth sends a message per
// patch) and the most name-like run of letters in each record is taken. Both the raw
// bytes and the common "7-bit packed" form (each 8 bytes = 1 byte of high bits + 7 data
// bytes) are tried; whichever gives more believable names wins.

const PRINTABLE = (b) => b >= 0x20 && b <= 0x7e;

// 7-bit unpacking: groups of 8, first byte carries bit 7 of the following 7 bytes.
function unpack7(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 8) {
    const hi = data[i];
    for (let j = 1; j < 8 && i + j < data.length; j++) {
      out.push(data[i + j] | (((hi >> (j - 1)) & 1) << 7));
    }
  }
  return out;
}

// Same idea with the high bits taken from the most significant end (some makers do this).
function unpack7msb(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 8) {
    const hi = data[i];
    for (let j = 1; j < 8 && i + j < data.length; j++) {
      out.push(data[i + j] | (((hi >> (7 - j)) & 1) << 7));
    }
  }
  return out;
}

function bestName(bytes) {
  let best = '';
  let bestScore = 0;
  let run = [];
  const consider = () => {
    if (run.length < 2) return;
    const s = String.fromCharCode(...run).slice(0, 16).trim();
    const letters = (s.match(/[A-Za-z]/g) || []).length;
    if (letters < 2) return;
    // names are short, mostly letters, start with a letter or digit
    const score = letters * 2 + Math.min(s.length, 16) - (/^[A-Za-z0-9]/.test(s) ? 0 : 6) - (s.length > 16 ? 8 : 0);
    if (score > bestScore) { bestScore = score; best = s; }
  };
  for (const b of bytes) {
    if (PRINTABLE(b)) run.push(b);
    else { consider(); run = []; }
  }
  consider();
  return { name: best, score: bestScore };
}

function splitRecords(data, count) {
  const size = Math.floor(data.length / count);
  const recs = [];
  if (size < 16) return recs;
  for (let i = 0; i < count; i++) recs.push(data.slice(i * size, (i + 1) * size));
  return recs;
}

// Each data byte split into two 4-bit halves (high first, or low first).
function nibblesHL(data) {
  const out = [];
  for (let i = 0; i + 1 < data.length; i += 2) out.push(((data[i] & 15) << 4) | (data[i + 1] & 15));
  return out;
}
function nibblesLH(data) {
  const out = [];
  for (let i = 0; i + 1 < data.length; i += 2) out.push(((data[i + 1] & 15) << 4) | (data[i] & 15));
  return out;
}
const raw = (d) => d;
const DECODERS = [['raw', raw], ['packed', unpack7], ['packed-msb', unpack7msb], ['nibbles', nibblesHL], ['nibbles-lh', nibblesLH]];

// Bytes every message starts with (maker id, model, command...), so they can be skipped.
function headerLength(bodies) {
  if (bodies.length < 2) return Math.min(6, Math.max(0, (bodies[0]?.length || 0) - 16));
  let n = 0;
  const shortest = Math.min(...bodies.map((b) => b.length));
  while (n < Math.min(12, shortest) && bodies.every((b) => b[n] === bodies[0][n])) n++;
  return n;
}

// All name-like runs in a byte stream, with where they start.
function runsIn(bytes) {
  const runs = [];
  let start = -1;
  const close = (end) => {
    if (start < 0) return;
    const s = String.fromCharCode(...bytes.slice(start, end)).trim();
    if (s.length >= 2 && s.length <= 20 && (s.match(/[A-Za-z]/g) || []).length >= 2) runs.push({ at: start, name: s.slice(0, 16) });
    start = -1;
  };
  for (let i = 0; i < bytes.length; i++) {
    if (PRINTABLE(bytes[i])) { if (start < 0) start = i; } else close(i);
  }
  close(bytes.length);
  return runs;
}

// Names sit at a fixed distance from each other in a bank: find that distance and
// follow the chain of runs that keep it.
function strideChain(stream, count) {
  const runs = runsIn(stream);
  if (runs.length < count / 2) return null;
  const gaps = new Map();
  for (let i = 1; i < runs.length; i++) {
    const g = runs[i].at - runs[i - 1].at;
    if (g >= 16) gaps.set(g, (gaps.get(g) || 0) + 1);
  }
  let stride = 0, best = 0;
  for (const [g, n] of gaps) if (n > best) { best = n; stride = g; }
  if (!stride) return null;
  const byAt = new Map(runs.map((r) => [r.at, r]));
  let bestChain = [];
  for (const r of runs) {
    const chain = [];
    for (let at = r.at; chain.length < count; at += stride) {
      const hit = byAt.get(at);
      if (!hit) break;
      chain.push(hit.name);
    }
    if (chain.length > bestChain.length) bestChain = chain;
    if (bestChain.length >= count) break;
  }
  return bestChain.length ? bestChain : null;
}

function score(names, count) {
  const named = names.filter((n) => n && n.length >= 2).length;
  return { quality: named / count, distinct: new Set(names.filter(Boolean)).size };
}

// messages: array of Uint8Array/number[] SysEx messages (each starting 0xF0, ending 0xF7).
// Returns { names: string[count] | null, how, quality } — quality is the share of patches named.
export function namesFromDump(messages, count = 128) {
  const bodies = messages.map((m) => Array.from(m).slice(1, m[m.length - 1] === 0xf7 ? -1 : undefined));
  if (!bodies.length) return { names: null, quality: 0, how: 'none' };
  const head = headerLength(bodies);
  const candidates = [];
  for (const [how, decode] of DECODERS) {
    // a) one message per patch
    if (bodies.length >= count) {
      const sized = bodies.map((b, i) => ({ b, i })).sort((x, y) => y.b.length - x.b.length).slice(0, count);
      const names = sized.sort((x, y) => x.i - y.i).map(({ b }) => bestName(decode(b.slice(head))).name);
      candidates.push({ names, how: `${how}/per-message`, ...score(names, count) });
    }
    const stream = decode(bodies.flatMap((b) => b.slice(head)));
    // b) names at a fixed spacing anywhere in the data (preferred: exact positions)
    if (count > 1) {
      const chain = strideChain(stream, count);
      if (chain) {
        const names = [...chain, ...new Array(Math.max(0, count - chain.length)).fill('')].slice(0, count);
        candidates.push({ names, how: `${how}/stride`, ...score(names, count) });
      }
    }
    // c) the bank split into equal records
    const recs = splitRecords(stream, count);
    if (count > 1 && recs.length === count) {
      const names = recs.map((r) => bestName(r).name);
      candidates.push({ names, how: `${how}/equal-split`, ...score(names, count) });
    }
    if (count === 1) {
      candidates.push({ names: [bestName(stream).name], how: `${how}/single`, ...score([bestName(stream).name], 1) });
    }
  }
  if (!candidates.length) return { names: null, quality: 0, how: 'none' };
  candidates.sort((a, b) => b.quality * b.distinct - a.quality * a.distinct);
  const best = candidates[0];
  const minDistinct = count >= 10 ? 10 : 1;
  if (best.quality < 0.4 || best.distinct < minDistinct) return { names: null, quality: best.quality, how: best.how };
  return best;
}

// A short, readable description of what arrived, for the screen and the monitor.
export function describeDump(messages) {
  const sizes = messages.map((m) => m.length);
  const total = sizes.reduce((a, b) => a + b, 0);
  const first = Array.from(messages[0] || []).slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join(' ');
  const samples = runsIn(messages.flatMap((m) => Array.from(m))).slice(0, 6).map((r) => r.name);
  const uniq = [...new Set(sizes)];
  return {
    text: `${messages.length} message(s), ${total.toLocaleString()} bytes; sizes ${uniq.slice(0, 4).join(', ')}${uniq.length > 4 ? '…' : ''}; starts ${first}`,
    samples,
  };
}

// Patch names also travel as NRPN 7:0-7:7 (UIPatchNameA-H): two letters per 14-bit value.
export function nameFromNrpnPairs(values) {
  let s = '';
  for (const v of values) {
    if (v == null) continue;
    const a = (v >> 7) & 0x7f;
    const b = v & 0x7f;
    if (PRINTABLE(a)) s += String.fromCharCode(a);
    if (PRINTABLE(b)) s += String.fromCharCode(b);
  }
  return s.trim();
}

export function toSyxBlob(messages) {
  const total = messages.reduce((n, m) => n + m.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const m of messages) { out.set(m, o); o += m.length; }
  return new Blob([out], { type: 'application/octet-stream' });
}

// Split a .syx file back into its messages.
export function messagesFromSyx(bytes) {
  const msgs = [];
  let start = -1;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0xf0) start = i;
    else if (bytes[i] === 0xf7 && start >= 0) { msgs.push(bytes.slice(start, i + 1)); start = -1; }
  }
  return msgs;
}
