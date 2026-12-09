// Patch names read from the synth (stored patches, or the name it reports for the current
// patch), kept in this browser per bank.

const LS_NAMES = 'ubxad.banknames.v1';

function loadRead() {
  try { return JSON.parse(localStorage.getItem(LS_NAMES)) || {}; } catch { return {}; }
}
let readNames = loadRead(); // { "0": [128 names], "1": [...], ... } and single names

export function saveBankNames(bank, names) {
  readNames[bank] = names.slice(0, 128);
  try { localStorage.setItem(LS_NAMES, JSON.stringify(readNames)); } catch { /* storage full */ }
}
export function savePatchName(bank, patch, name) {
  const list = readNames[bank] ? readNames[bank].slice() : new Array(128).fill('');
  list[patch - 1] = name;
  saveBankNames(bank, list);
}
export function bankSource(bank) {
  const n = (readNames[bank] || []).filter(Boolean).length;
  if (n) return `${n} names saved from your synth (kept until you read them again)`;
  return 'names not read from the synth yet';
}
// Everything saved, for a backup file, and loading one back.
export function exportNames() {
  return { app: 'ubxa-d-editor', kind: 'patch-names', banks: { A: readNames[0] || [], B: readNames[1] || [], C: readNames[2] || [], D: readNames[3] || [] } };
}
export function importNames(data) {
  const banks = data?.banks;
  if (!banks || typeof banks !== 'object') return 0;
  let count = 0;
  ['A', 'B', 'C', 'D'].forEach((letter, bank) => {
    const list = banks[letter];
    if (!Array.isArray(list)) return;
    const clean = list.slice(0, 128).map((n) => (typeof n === 'string' ? n.slice(0, 16) : ''));
    while (clean.length < 128) clean.push('');
    saveBankNames(bank, clean);
    count += clean.filter(Boolean).length;
  });
  return count;
}
export function bankIsRead(bank) {
  return Boolean(readNames[bank]?.some((n) => n));
}
// Only names that came from the synth are shown (factory names are never guessed in
// place of your own patches).
export function presetName(bank, patch) {
  return readNames[bank]?.[patch - 1] || '';
}
