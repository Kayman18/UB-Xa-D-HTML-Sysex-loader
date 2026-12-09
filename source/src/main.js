import './style.css';
import {
  ALL_CONTROLS, byId, COMBOS, DEFAULT_CC, DEFAULT_PATCH, nrpnKey,
  optionToValue, valueToOption, snap, formatValue, to14, from14, msgLabel,
} from './params.js';
import { PANEL, ARP_ROW, SEQ_ROW, VOICE_ROW, GLIDE_ROW, VINTAGE_ROW } from './layout.js';
import { MM_SOURCES, MM_DESTS } from './params.js';
import { presetName, saveBankNames, savePatchName, bankSource, bankIsRead, exportNames, importNames } from './presets.js';
import { namesFromDump, nameFromNrpnPairs, toSyxBlob, messagesFromSyx, describeDump } from './sysex.js';
import {
  patchRequest, DumpReader, fileRequest, FileReceiver, isFileHeader, isFilePacket, isHandshake,
  decodeFileMessages, namesInBank, retarget, nameInPatch, headerFileName, renamePatchFile,
} from './ubxa.js';
import { diffIndices, deriveEntry, deriveCombo, valuesFromEntry } from './patchmap.js';
import { Midi, describe } from './midi.js';

const $ = (sel) => document.querySelector(sel);
const LS_MAP = 'ubxad.ccmap.v2';
const LS_LIB = 'ubxad.library.v1';
const LS_CUR = 'ubxad.layers.v2';
const LS_PORTS = 'ubxad.ports.v1';

const load = (k, fallback) => {
  try { const v = JSON.parse(localStorage.getItem(k)); return v ?? fallback; } catch { return fallback; }
};
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } };

const savedLayers = load(LS_CUR, {});
const savedPorts = load(LS_PORTS, {});
const state = {
  // Bi-timbral: Upper and Lower each hold a full sound on their own MIDI channel.
  layers: {
    upper: { ...DEFAULT_PATCH, ...(savedLayers.upper || {}) },
    lower: { ...DEFAULT_PATCH, ...(savedLayers.lower || {}) },
  },
  channels: { upper: savedPorts.ch ?? 0, lower: savedPorts.lowerCh ?? 1 },
  layer: 'upper',
  get patch() { return this.layers[this.layer]; },
  ccMap: { ...DEFAULT_CC, ...load(LS_MAP, {}) },
  shiftLatched: false,
  shiftHeld: false,
  learning: false,
  learnTarget: null,
  octave: 3,
  // how the bank is sent (CC 32 like the person's own app, by default); checked against the
  // patch the synth actually loads, and switched if another way works
  bankStyle: load('ubxad.bankstyle2', 'lsb'),
  positionKnown: false, // true once the editor knows which bank/patch is active
  activeName: '',
  synthMidiReady: false,
  twoWay: false,
  justEnabled: false,
};

const midi = new Midi();
const views = {}; // control id -> { set(value) }
const compare = { on: false, edited: null, layer: 'upper' }; // Compare button state

// NRPN parameters shared by several switches (bitmasks and combos)
const groupMembers = {};
for (const c of ALL_CONTROLS) {
  if (c.msg.kind === 'nrpn' && (c.msg.enc === 'bit' || c.msg.enc === 'combo')) {
    (groupMembers[nrpnKey(c)] ||= []).push(c);
  }
}

/* ---------------- monitor + LCD ---------------- */
const logEl = $('#log');
function log(dir, text) {
  const li = document.createElement('li');
  li.className = dir;
  li.textContent = `${dir === 'in' ? '←' : dir === 'out' ? '→' : '•'} ${text}`;
  logEl.prepend(li);
  while (logEl.children.length > 80) logEl.lastChild.remove();
}
midi.onSent = (text) => log('out', text);

const lcd1 = $('#lcd-1');
const lcd2 = $('#lcd-2');
const pad16 = (s) => String(s).slice(0, 16);
let lcdTimer = 0;
function lcd(line1, line2, { hold = false } = {}) {
  lcd1.textContent = pad16(line1);
  lcd2.textContent = pad16(line2);
  clearTimeout(lcdTimer);
  if (!hold) lcdTimer = setTimeout(lcdIdle, 4000);
}
function presetLine() {
  const bank = Number($('#inp-bank').value) || 0;
  const num = Number($('#inp-prog').value) || 1;
  if (!state.positionKnown && state.activeName) return `---- ${state.activeName}`;
  const name = presetName(bank, num) || (state.positionKnown ? state.activeName : '');
  return `${'ABCD'[bank]}${String(num).padStart(3, '0')} ${name || 'name not read'}`;
}
function lcdIdle() {
  const layer = state.layer === 'upper' ? 'Upper' : 'Lower';
  lcd(presetLine(), `${layer} ch${state.channels[state.layer] + 1} ${midi.output ? 'USB ok' : 'No USB'}`, { hold: true });
}

/* ---------------- sending ---------------- */
function encodeNrpn(c, patch) {
  const m = c.msg;
  const v = patch[c.id];
  if (m.enc === 'cont') return to14(v);
  if (m.enc === 'range') return m.min + Math.round((v * (m.max - m.min)) / 127);
  if (m.enc === 'enum') {
    if (c.type === 'switch') return m.values[v >= 64 ? 1 : 0];
    return m.values[valueToOption(v, c.options.length)];
  }
  const key = nrpnKey(c);
  if (m.enc === 'combo') return COMBOS[key].encode(patch);
  // bitmask: OR every switch that shares this parameter
  return groupMembers[key].reduce((acc, g) => (patch[g.id] >= 64 ? acc | g.msg.bit : acc), 0);
}

function sendMsg(m, c, v) {
  if (m.kind === 'cc') {
    const override = m === c.msg ? state.ccMap[c.id] : undefined;
    if (override !== undefined && override !== m.cc) {
      if (override >= 0) midi.cc(override, v);
      return;
    }
    if (m.lsb !== undefined) midi.cc14(m.cc, m.lsb, to14(v));
    else midi.cc(m.cc, v);
  }
}

function sendControl(id) {
  if (!midi.output) { warnNotConnected(); return; }
  const c = byId[id];
  const v = state.patch[id];
  if (c.msg.kind === 'cc') {
    sendMsg(c.msg, c, v);
    (c.also || []).forEach((m) => sendMsg(m, c, v));
  } else {
    midi.nrpn(c.msg.n[0], c.msg.n[1], encodeNrpn(c, state.patch));
  }
}

function sendAll() {
  if (!midi.output) { log('info', 'Not connected: pick a "Send to" port first.'); lcd('Not connected', 'Pick a port'); return; }
  const seen = new Set();
  const queue = [];
  for (const c of ALL_CONTROLS) {
    const key = nrpnKey(c);
    if (key && groupMembers[key]) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    queue.push(c.id);
  }
  queue.forEach((id, i) => setTimeout(() => sendControl(id), i * 6));
  lcd('Sending sound', `${queue.length} settings`);
}

/* ---------------- undo / redo ---------------- */
const undoStack = [];
const redoStack = [];
let burstOpen = false;
let burstTimer = 0;
function remember() {
  if (!burstOpen) {
    undoStack.push({ layer: state.layer, patch: { ...state.patch } });
    if (undoStack.length > 100) undoStack.shift();
    redoStack.length = 0;
    burstOpen = true;
    updateUndoButtons();
  }
  clearTimeout(burstTimer);
  burstTimer = setTimeout(() => { burstOpen = false; }, 600);
}
function newStep() { burstOpen = false; remember(); }
function applyPatch(patch) {
  for (const c of ALL_CONTROLS) if (c.id in patch) setValue(c.id, patch[c.id], { send: false, record: false });
  sendAll();
}
function undo() {
  const snap = undoStack.pop();
  if (!snap) return;
  burstOpen = false;
  if (snap.layer !== state.layer) selectLayer(snap.layer);
  redoStack.push({ layer: snap.layer, patch: { ...state.patch } });
  applyPatch(snap.patch);
  updateUndoButtons();
}
function redo() {
  const snap = redoStack.pop();
  if (!snap) return;
  burstOpen = false;
  if (snap.layer !== state.layer) selectLayer(snap.layer);
  undoStack.push({ layer: snap.layer, patch: { ...state.patch } });
  applyPatch(snap.patch);
  updateUndoButtons();
}
function updateUndoButtons() {
  $('#btn-undo').disabled = !undoStack.length;
  $('#btn-redo').disabled = !redoStack.length;
}

/* ---------------- value changes ---------------- */
let saveTimer = 0;
function setValue(id, value, { send = true, record = true, show = send } = {}) {
  const c = byId[id];
  let v = Math.max(0, Math.min(127, Math.round(value)));
  if (c.steps) v = snap(v, c.steps);
  const changed = state.patch[id] !== v;
  if (changed && send && record) remember();
  // like the synth: touching a control while comparing leaves Compare and edits from there
  if (changed && send && record && compare.on) endCompare({ restore: false });
  state.patch[id] = v;
  views[id]?.set(v);
  if (send && changed) sendControl(id);
  if (show) lcd(`${c.section}`.toUpperCase(), `${c.label}: ${formatValue(c, v)}`);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(LS_CUR, state.layers), 300);
}

/* ---------------- learn ---------------- */
function beginLearnFor(id) {
  const c = byId[id];
  if (c.msg.kind !== 'cc') {
    log('info', `${c.label} uses a fixed NRPN message (${msgLabel(c)}); nothing to learn.`);
    lcd('Fixed message', msgLabel(c));
    return;
  }
  state.learnTarget = id;
  document.querySelectorAll('.learn-target').forEach((el) => el.classList.remove('learn-target'));
  document.querySelector(`[data-id="${id}"]`)?.classList.add('learn-target');
  lcd('Learn', `Move ${c.label}`, { hold: true });
}
function setLearning(on) {
  state.learning = on;
  state.learnTarget = null;
  document.body.classList.toggle('learning', on);
  $('#btn-learn').setAttribute('aria-pressed', String(on));
  $('#btn-learn').classList.toggle('on', on);
  $('#learn-banner').hidden = !on;
  document.querySelectorAll('.learn-target').forEach((el) => el.classList.remove('learn-target'));
  if (!on) lcdIdle();
}

/* ---------------- shift ---------------- */
function updateShift() {
  const on = state.shiftLatched || state.shiftHeld;
  document.body.classList.toggle('shift', on);
  $('#btn-shift').classList.toggle('on', on);
  $('#btn-shift').setAttribute('aria-pressed', String(on));
}

/* ---------------- control views ---------------- */
function knobSvg() {
  const ticks = Array.from({ length: 24 }, (_, i) => {
    const a = (i * 15 * Math.PI) / 180;
    const x1 = 32 + 21 * Math.sin(a), y1 = 32 - 21 * Math.cos(a);
    const x2 = 32 + 25 * Math.sin(a), y2 = 32 - 25 * Math.cos(a);
    return `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" />`;
  }).join('');
  return `
    <svg viewBox="0 0 64 64" aria-hidden="true">
      <defs><radialGradient id="knobShine" cx="40%" cy="35%" r="70%"><stop offset="0" stop-color="#3d3d3b"/><stop offset="1" stop-color="#121212"/></radialGradient></defs>
      <path class="arc-track" d="M11.5 52.5 A29 29 0 1 1 52.5 52.5" />
      <path class="arc" d="" />
      <circle class="skirt" cx="32" cy="32" r="26.5" />
      <g class="rot">
        <g class="knurl">${ticks}</g>
        <circle class="cap" cx="32" cy="32" r="19" />
        <path class="pointer" d="M32 8.5 L28.6 14.5 L35.4 14.5 Z" />
      </g>
    </svg>`;
}

function polar(deg, r) {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [32 + r * Math.cos(rad), 32 + r * Math.sin(rad)];
}

function makeKnob(c) {
  const el = document.createElement('div');
  el.className = 'knob';
  el.dataset.id = c.id;
  el.tabIndex = 0;
  el.setAttribute('role', 'slider');
  el.setAttribute('aria-label', `${c.section} ${c.label}`);
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', '127');
  if (c.tip) el.title = c.tip;
  el.innerHTML = knobSvg();
  const rot = el.querySelector('.rot');
  const arc = el.querySelector('.arc');
  views[c.id] = {
    set(v) {
      const deg = -135 + (v / 127) * 270;
      rot.setAttribute('transform', `rotate(${deg.toFixed(2)} 32 32)`);
      const [sx, sy] = polar(-135, 29);
      const [ex, ey] = polar(deg, 29);
      arc.setAttribute('d', v === 0 ? '' : `M${sx.toFixed(2)} ${sy.toFixed(2)} A29 29 0 ${deg + 135 > 180 ? 1 : 0} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`);
      el.setAttribute('aria-valuenow', String(v));
      el.setAttribute('aria-valuetext', formatValue(c, v));
    },
  };
  let startY = 0, startV = 0, dragging = false;
  el.addEventListener('pointerdown', (e) => {
    if (state.learning) { beginLearnFor(c.id); return; }
    dragging = true; startY = e.clientY; startV = state.patch[c.id];
    el.setPointerCapture(e.pointerId);
    el.classList.add('active');
    lcd(c.section.toUpperCase(), `${c.label}: ${formatValue(c, startV)}`);
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    setValue(c.id, startV + (startY - e.clientY) * (e.shiftKey ? 0.15 : 0.6));
  });
  const end = () => { dragging = false; el.classList.remove('active'); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('dblclick', () => setValue(c.id, c.def));
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = c.steps ? 127 / (c.steps - 1) : e.shiftKey ? 1 : 4;
    setValue(c.id, state.patch[c.id] + (e.deltaY < 0 ? step : -step));
  }, { passive: false });
  el.addEventListener('keydown', (e) => {
    const step = c.steps ? 127 / (c.steps - 1) : e.shiftKey ? 10 : 1;
    const map = { ArrowUp: step, ArrowRight: step, ArrowDown: -step, ArrowLeft: -step, PageUp: 16, PageDown: -16 };
    if (e.key in map) { e.preventDefault(); setValue(c.id, state.patch[c.id] + map[e.key]); }
    if (e.key === 'Home') setValue(c.id, 0);
    if (e.key === 'End') setValue(c.id, 127);
  });
  el.addEventListener('focus', () => lcd(c.section.toUpperCase(), `${c.label}: ${formatValue(c, state.patch[c.id])}`));
  return el;
}

function capButton(label, extraClass = '') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `cap-btn ${extraClass}`.trim();
  b.innerHTML = '<span class="cap"><span class="led"></span></span>';
  b.setAttribute('aria-label', label);
  return b;
}

function makeSwitch(c) {
  const b = capButton(`${c.section} ${c.label}`);
  b.dataset.id = c.id;
  if (c.tip) b.title = c.tip;
  views[c.id] = {
    set(v) {
      const on = v >= 64;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    },
  };
  b.addEventListener('click', () => {
    if (state.learning) { beginLearnFor(c.id); return; }
    const turningOn = state.patch[c.id] < 64;
    if (turningOn && c.excl) {
      newStep();
      for (const o of ALL_CONTROLS) if (o.excl === c.excl && o.id !== c.id) setValue(o.id, 0, { send: false, record: false });
    }
    setValue(c.id, turningOn ? 127 : 0);
  });
  return b;
}

function makeSelect(c) {
  const wrap = document.createElement('div');
  wrap.className = 'wave-sel';
  const leds = document.createElement('div');
  leds.className = 'wave-leds';
  const n = c.options.length;
  leds.style.gridTemplateColumns = `repeat(${n <= 4 ? n : n <= 8 ? Math.ceil(n / 2) : 6}, auto)`;
  const items = c.options.map((name, i) => {
    const s = document.createElement('button');
    s.type = 'button';
    s.className = 'wave-led';
    s.innerHTML = `<span class="led"></span><span class="wl">${name}</span>`;
    s.setAttribute('aria-label', `${c.label} ${name}`);
    s.addEventListener('click', () => {
      if (state.learning) { beginLearnFor(c.id); return; }
      setValue(c.id, optionToValue(i, c.options.length));
    });
    leds.append(s);
    return s;
  });
  const b = capButton(`${c.section} ${c.label}: next waveform`);
  b.dataset.id = c.id;
  b.addEventListener('click', () => {
    if (state.learning) { beginLearnFor(c.id); return; }
    const n = c.options.length;
    const idx = (valueToOption(state.patch[c.id], n) + 1) % n;
    setValue(c.id, optionToValue(idx, n));
  });
  wrap.append(leds, b);
  views[c.id] = {
    set(v) {
      const idx = valueToOption(v, c.options.length);
      items.forEach((s, i) => {
        s.classList.toggle('on', i === idx);
        s.setAttribute('aria-pressed', String(i === idx));
      });
      b.classList.toggle('on', true);
    },
  };
  return wrap;
}

function makeControl(c) {
  if (c.type === 'knob') return makeKnob(c);
  if (c.type === 'switch') return makeSwitch(c);
  return makeSelect(c);
}

/* ---------------- panel ---------------- */
const actionButtons = {};
function makeAction(cell) {
  const b = capButton(cell.label);
  b.dataset.action = cell.action;
  actionButtons[cell.action] = b;
  b.addEventListener('click', () => runAction(cell.action));
  return b;
}

function makeCell(cell) {
  const el = document.createElement('div');
  el.className = 'cell';
  if (cell.top) {
    const t = document.createElement('div');
    t.className = 'top-lbl';
    t.textContent = cell.top;
    el.append(t);
  }
  const faces = document.createElement('div');
  faces.className = 'faces';
  if (cell.action) {
    faces.append(makeAction(cell));
    el.classList.add(`cell-switch`);
  } else {
    const c = byId[cell.id];
    el.classList.add(`cell-${c.type}`);
    const main = document.createElement('div');
    main.className = 'face face-main';
    main.append(makeControl(c));
    faces.append(main);
    if (cell.shift) {
      const sc = byId[cell.shift];
      const sh = document.createElement('div');
      sh.className = 'face face-shift';
      sh.append(makeControl(sc));
      faces.append(sh);
      el.classList.add('has-shift');
    }
  }
  el.append(faces);
  const lbl = document.createElement('div');
  lbl.className = 'lbl';
  lbl.textContent = cell.action ? cell.label : byId[cell.id].label;
  el.append(lbl);
  const sl = document.createElement('div');
  sl.className = 'shift-lbl';
  sl.textContent = cell.shift ? byId[cell.shift].label : cell.shiftLabel || '';
  el.append(sl);
  return el;
}

function renderRow(row) {
  const r = document.createElement('div');
  r.className = 'band';
  if (row.heading) {
    const h = document.createElement('div');
    h.className = 'band-heading';
    h.innerHTML = `<span>${row.heading}</span>`;
    r.append(h);
  }
  const cells = document.createElement('div');
  cells.className = 'band-cells';
  let currentGroup = null;
  let groupEl = null;
  for (const cell of row.cells) {
    if (cell.group) {
      if (cell.group !== currentGroup) {
        currentGroup = cell.group;
        groupEl = document.createElement('div');
        groupEl.className = 'cell-group';
        const gl = document.createElement('div');
        gl.className = 'group-lbl';
        gl.innerHTML = `<span>${row.groups[cell.group]}</span>`;
        const gc = document.createElement('div');
        gc.className = 'group-cells';
        groupEl.append(gl, gc);
        cells.append(groupEl);
      }
      groupEl.lastChild.append(makeCell(cell));
    } else {
      currentGroup = null;
      cells.append(makeCell(cell));
    }
  }
  r.append(cells);
  if (row.note) {
    const n = document.createElement('div');
    n.className = 'band-note';
    n.innerHTML = `<span>${row.note}</span>`;
    r.append(n);
  }
  return r;
}

function renderPanel() {
  const panel = $('#panel');
  panel.innerHTML = '';
  for (const col of PANEL) {
    const sec = document.createElement('section');
    sec.className = `col col-${col.id} col-${col.width}`;
    sec.setAttribute('aria-label', col.subtitle ? `${col.title} and ${col.subtitle}` : col.title);
    const h = document.createElement('h2');
    h.className = 'col-title';
    h.innerHTML = `<span>${col.title}</span>`;
    sec.append(h);
    col.rows.forEach((row, i) => {
      if (i === 2) {
        const mid = document.createElement(col.subtitle ? 'h2' : 'div');
        mid.className = `col-title mid${col.subtitle ? '' : ' empty'}`;
        mid.innerHTML = col.subtitle ? `<span>${col.subtitle}</span>` : '';
        sec.append(mid);
      }
      sec.append(renderRow(row));
    });
    panel.append(sec);
  }
  const arp = $('#arp-strip');
  arp.innerHTML = '<h2 class="col-title"><span>Arpeggiator settings</span></h2>';
  arp.append(renderRow(ARP_ROW));
  const seq = $('#seq-strip');
  seq.innerHTML = '<h2 class="col-title"><span>Sequencer &amp; Tempo</span></h2>';
  seq.append(renderRow(SEQ_ROW));
  renderMatrix();
  document.querySelectorAll('[data-cell]').forEach((slot) => {
    const cell = slot.dataset.cell.startsWith('@')
      ? { action: slot.dataset.cell.slice(1), label: slot.dataset.label, shiftLabel: slot.dataset.shift }
      : { id: slot.dataset.cell };
    slot.replaceWith(makeCell(cell));
  });
  for (const c of ALL_CONTROLS) views[c.id]?.set(state.patch[c.id]);
  updateLayerLeds();
}

/* ---------------- voices + mod matrix ---------------- */
function renderMatrix() {
  const host = $('#matrix');
  host.innerHTML = '';
  const voices = document.createElement('div');
  voices.className = 'mm-voices';
  voices.innerHTML = '<h2 class="col-title"><span>Voices</span></h2>';
  voices.append(renderRow(VOICE_ROW), renderRow(GLIDE_ROW), renderRow(VINTAGE_ROW));

  const mm = document.createElement('div');
  mm.className = 'mm';
  mm.innerHTML = '<h2 class="col-title"><span>Mod Matrix</span></h2>';
  const table = document.createElement('div');
  table.className = 'mm-table';
  table.setAttribute('role', 'table');
  table.innerHTML = '<div class="mm-row mm-head" role="row"><span role="columnheader">Bus</span><span role="columnheader">Source</span><span role="columnheader">Destination</span><span role="columnheader">Amount</span></div>';
  const optionList = (opts) => opts.map((o, i) => `<option value="${i}">${o}</option>`).join('');
  for (let b = 1; b <= 8; b++) {
    const row = document.createElement('div');
    row.className = 'mm-row';
    row.setAttribute('role', 'row');
    row.innerHTML = `
      <span class="mm-bus" role="cell">${b}</span>
      <span role="cell"><select aria-label="Bus ${b} source">${optionList(MM_SOURCES)}</select></span>
      <span role="cell"><select aria-label="Bus ${b} destination">${optionList(MM_DESTS)}</select></span>
      <span role="cell" class="mm-amt"><input type="range" min="0" max="127" aria-label="Bus ${b} amount" /><output></output></span>`;
    const [src, dst] = row.querySelectorAll('select');
    const amt = row.querySelector('input');
    const out = row.querySelector('output');
    const srcId = `mm${b}Src`, dstId = `mm${b}Dst`, amtId = `mm${b}Amt`;
    const sync = () => row.classList.toggle('active', src.value !== '0' && dst.value !== '0');
    views[srcId] = { set(v) { src.value = String(valueToOption(v, MM_SOURCES.length)); sync(); } };
    views[dstId] = { set(v) { dst.value = String(valueToOption(v, MM_DESTS.length)); sync(); } };
    views[amtId] = { set(v) { amt.value = String(v); out.textContent = formatValue(byId[amtId], v); } };
    src.addEventListener('change', () => setValue(srcId, optionToValue(Number(src.value), MM_SOURCES.length)));
    dst.addEventListener('change', () => setValue(dstId, optionToValue(Number(dst.value), MM_DESTS.length)));
    amt.addEventListener('input', () => setValue(amtId, Number(amt.value)));
    amt.addEventListener('dblclick', () => setValue(amtId, 64));
    table.append(row);
  }
  mm.append(table);
  const voiceHost = $('#voices');
  if (voiceHost) { voiceHost.innerHTML = ''; voiceHost.append(voices); host.append(mm); } else host.append(voices, mm);
}

function refreshViews() {
  for (const c of ALL_CONTROLS) views[c.id]?.set(state.patch[c.id]);
}

/* ---------------- layers ---------------- */
function updateLayerLeds() {
  actionButtons['layer-upper']?.classList.toggle('on', state.layer === 'upper');
  actionButtons['layer-lower']?.classList.toggle('on', state.layer === 'lower');
  actionButtons['layer-upper']?.setAttribute('aria-pressed', String(state.layer === 'upper'));
  actionButtons['layer-lower']?.setAttribute('aria-pressed', String(state.layer === 'lower'));
}
function selectLayer(name) {
  for (const n of [...held.keys()]) noteOff(n);
  state.layer = name;
  midi.channel = state.channels[name];
  document.body.dataset.layer = name;
  refreshViews();
  updateLayerLeds();
  lcdIdle();
  // with the patch layout learned, read that layer's patch so the knobs show it
  if (patchMap && midi.output && midi.sysex && !learn.running && !scan.running) {
    readActiveName({ lower: name === 'lower' }).then(() => {
      if (nameReader.raw && state.layer === name) {
        const n = applyPatchRaw(nameReader.raw, name);
        if (n) lcd(`${name === 'lower' ? 'Lower' : 'Upper'}: ${nameReader.name || ''}`, 'Knobs from synth');
      }
    });
  }
}

function runAction(action) {
  switch (action) {
    case 'layer-upper': selectLayer('upper'); break;
    case 'layer-lower': selectLayer('lower'); break;
    case 'oct-down': shiftOct(-1); break;
    case 'oct-up': shiftOct(1); break;
    case 'panic':
      for (const n of [...held.keys()]) noteOff(n);
      midi.panic();
      lcd('All notes off', '');
      break;
    case 'seq-play':
      midi.realtime(0xfa);
      actionButtons['seq-play']?.classList.add('on');
      lcd('Sequencer', 'Play');
      break;
    case 'seq-stop':
      midi.realtime(0xfc);
      actionButtons['seq-play']?.classList.remove('on');
      lcd('Sequencer', 'Stop');
      break;
    case 'test': $('#btn-test').click(); break;
    case 'sync': $('#btn-sync').click(); break;
    case 'dlg-usb': openPanelDialog('dlg-usb'); break;
    case 'dlg-arp': openPanelDialog('dlg-arp'); break;
    case 'dlg-voice': openPanelDialog('dlg-voice'); break;
    case 'dlg-mod': openPanelDialog('dlg-mod'); break;
    case 'copy-layer': {
      const other = state.layer === 'upper' ? 'lower' : 'upper';
      state.layers[other] = { ...state.patch };
      save(LS_CUR, state.layers);
      lcd(`Copied to ${other}`, 'Send All to hear');
      break;
    }
    default: break;
  }
}

/* ---------------- incoming MIDI ---------------- */
const nrpnIn = Array.from({ length: 16 }, () => ({ msb: 127, lsb: 127, dataMsb: 0 }));
const bankIn = Array.from({ length: 16 }, () => ({ msb: 0, lsb: 0 }));

// The synth sends bank + program change when you pick a patch on it (Program Change Tx on).
// Follow it on the display, and learn which bank controller it uses.
function onProgramIn(ch, prog) {
  if (ch !== state.channels.upper && ch !== state.channels.lower) return;
  const b = bankIn[ch];
  let bank = b.msb;
  if (b.msb === 0 && b.lsb > 0 && b.lsb <= 3) { bank = b.lsb; state.bankStyle = 'lsb'; save('ubxad.bankstyle', 'lsb'); }
  else if (b.msb > 0 && b.msb <= 3) { state.bankStyle = 'msb'; save('ubxad.bankstyle', 'msb'); }
  $('#inp-bank').value = String(Math.min(3, bank));
  $('#inp-prog').value = String(prog + 1);
  state.positionKnown = true;
  state.activeName = '';
  markPanelStale();
  lcd(presetLine(), 'From the synth');
  if (!scan.running) scheduleNameRead();
}
function markPanelStale() {
  document.body.classList.add('stale');
  log('info', 'A new patch is loaded on the synth. The knobs here still show your last edits: the synth doesn\'t report a patch\'s settings, so turn a knob to take over from there.');
}

function applyIncoming(layerName, id, v) {
  if (layerName === state.layer) setValue(id, v, { send: false, show: true });
  else state.layers[layerName][id] = v;
}

// Patch name sent as NRPN 7:0-7:7 (two letters each) when two-way sync is on.
const nameParts = new Array(8).fill(null);
let nameTimer = 0;
function onNameNrpn(lsb, value) {
  nameParts[lsb] = value;
  clearTimeout(nameTimer);
  nameTimer = setTimeout(() => {
    const name = nameFromNrpnPairs(nameParts);
    nameParts.fill(null);
    // Logged only: these name messages' encoding isn't confirmed, and decoding them
    // wrongly overwrote good names (e.g. "Y$N&P"). Names come from the SysEx read.
    if (name) log('in', `Name message from the synth (not used): ${name}`);
  }, 150);
}

function applyNrpn(layerName, key, value) {
  const [msb, lsb] = key.split(':').map(Number);
  if (msb === 7 && lsb <= 7) { onNameNrpn(lsb, value); return; }
  const members = ALL_CONTROLS.filter((c) => nrpnKey(c) === key);
  for (const c of members) {
    const m = c.msg;
    if (m.enc === 'cont') applyIncoming(layerName, c.id, from14(value));
    else if (m.enc === 'range') applyIncoming(layerName, c.id, Math.round(((value - m.min) * 127) / (m.max - m.min)));
    else if (m.enc === 'enum') {
      const idx = Math.max(0, m.values.indexOf(value));
      applyIncoming(layerName, c.id, c.type === 'switch' ? (idx ? 127 : 0) : optionToValue(idx, c.options.length));
    } else if (m.enc === 'bit') applyIncoming(layerName, c.id, value & m.bit ? 127 : 0);
  }
  if (COMBOS[key]) {
    for (const [id, v] of Object.entries(COMBOS[key].decode(value))) applyIncoming(layerName, id, v);
  }
}

midi.onMessage = (data) => {
  const bytes = [...data];
  const s = bytes[0];
  if (s === 0xf8 || s === 0xfe) return;
  if (s === 0xf0) {
    if (sendTrace.on) sendTrace.lines.push(`RX ${hexOf(bytes)}`);
    if (hsWaiter && isHandshake(bytes)) { hsWaiter(bytes); return; } // answers while sending a bank
    if (nameRead.active) { feedNameReader(bytes); return; }
    if (xfer.active || isFileHeader(bytes)) { feedTransfer(bytes); return; }
    onSysex(bytes);
    return;
  }
  log('in', describe(bytes));
  if ((s & 0xf0) === 0xc0) { onProgramIn(s & 0x0f, bytes[1]); return; }
  if ((s & 0xf0) !== 0xb0) return;
  const [, num, value] = bytes;
  const ch = s & 0x0f;
  if (num === 0) { bankIn[ch].msb = value; return; }
  if (num === 32) { bankIn[ch].lsb = value; return; }

  if (state.learning && state.learnTarget && ![6, 38, 98, 99].includes(num)) {
    const id = state.learnTarget;
    for (const k of Object.keys(state.ccMap)) if (k !== id && state.ccMap[k] === num) state.ccMap[k] = -1;
    state.ccMap[id] = num;
    save(LS_MAP, state.ccMap);
    log('info', `${byId[id].label} now uses CC ${num}`);
    lcd('Learned', `${byId[id].label} = CC ${num}`);
    setValue(id, value, { send: false });
    document.querySelector('.learn-target')?.classList.remove('learn-target');
    state.learnTarget = null;
    return;
  }

  const layerName = ch === state.channels.upper ? 'upper' : ch === state.channels.lower ? 'lower' : null;
  if (!layerName) return;
  const p = nrpnIn[ch];
  if (num === 99) { p.msb = value; return; }
  if (num === 98) { p.lsb = value; return; }
  if (num === 6) { p.dataMsb = value; return; }
  if (num === 38) {
    if (p.msb !== 127) applyNrpn(layerName, `${p.msb}:${p.lsb}`, (p.dataMsb << 7) | value);
    return;
  }
  for (const c of ALL_CONTROLS) {
    if (c.msg.kind !== 'cc') continue;
    if (state.ccMap[c.id] === num) applyIncoming(layerName, c.id, value);
  }
  save(LS_CUR, state.layers);
};

/* ---------------- connection ---------------- */
const status = $('#status');
function setStatus(text, ok) {
  status.textContent = text;
  status.className = `status ${ok ? 'on' : 'off'}`;
}
function fillPorts() {
  const remembered = load(LS_PORTS, {});
  const fill = (sel, ports, empty, key) => {
    const cur = sel.value || remembered[key] || '';
    sel.innerHTML = `<option value="">${empty}</option>`;
    for (const p of ports) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name;
      sel.append(o);
    }
    const guess = ports.find((p) => p.id === cur && p.state !== 'disconnected') || ports.find(isSynthPort) || (ports.length === 1 ? ports[0] : null);
    sel.value = guess ? guess.id : '';
  };
  fill($('#sel-out'), midi.outputs(), '— pick a port —', 'out');
  fill($('#sel-in'), midi.inputs(), '— none —', 'in');
  midi.selectOutput($('#sel-out').value);
  midi.selectInput($('#sel-in').value);
  const synthInputs = midi.inputs().filter(isSynthPort);
  midi.listenAlso(synthInputs);
  if (synthInputs.length > 1) log('info', `The synth has ${synthInputs.length} MIDI ports (${synthInputs.map((p) => p.name).join(', ')}); listening to all of them.`);
  updateStatus();
}
function updateStatus() {
  if (!midi.access) setStatus('Offline', false);
  else if (midi.output) setStatus(`Connected: ${midi.output.name}`, true);
  else setStatus(midi.outputs().length ? 'Pick a port' : 'No MIDI ports found', false);
  lcdIdle();
  if (!Midi.supported()) showHelp('nomidi');
  else if (connectRefused) showHelp('refused');
  else if (!midi.access) showHelp('waiting');
  else if (!midi.outputs().length) showHelp('noports');
  else if (!midi.output) showHelp('pickport');
  else showHelp(null);
}

/* Plain-words help when the editor can't reach the synth. */
let connectRefused = false;
const SYNTH_SIDE_STEPS = [
  'On the synth press <b>Shift + 1</b> (USB/MIDI). Check <b>Channel In Upper</b> is 1 (or All) and <b>Channel In Lower</b> is 2, matching “Upper ch” / “Lower ch” at the top here.',
  'In the same menu open <b>USB Control</b> and make sure <b>CC Rx</b> and <b>NRPN Rx</b> are on.',
  'Make sure the synth isn\'t in <b>Manual</b> mode (Manual LED off); in Manual mode it follows its own knobs.',
];
function showHelp(kind) {
  const box = $('#conn-help');
  const title = $('#conn-help-title');
  const body = $('#conn-help-body');
  const steps = $('#conn-help-steps');
  const copy = $('#help-copy');
  copy.hidden = true;
  if (!kind) { box.hidden = true; return; }
  box.hidden = false;
  box.dataset.kind = kind;
  let list = [];
  if (kind === 'nomidi') {
    title.textContent = 'This window can\'t talk to MIDI devices';
    body.innerHTML = 'The editor is open somewhere without Web MIDI (for example an app\'s built-in preview, Safari or Firefox). Nothing you change here can reach the synth from this window.';
    list = [
      'Copy this page\'s address with the button on the right.',
      'Open <b>Google Chrome</b> or <b>Microsoft Edge</b> on this computer and paste the address.',
      'When Chrome asks to “control and reprogram your MIDI devices”, press <b>Allow</b>.',
    ];
    copy.hidden = false;
  } else if (kind === 'refused') {
    title.textContent = 'MIDI access is blocked';
    body.innerHTML = 'The browser said no to MIDI for this page, so nothing reaches the synth.';
    list = [
      'Click the icon left of the address bar (site settings) and set <b>MIDI devices</b> to <b>Allow</b>.',
      'Reload the page, or press <b>Try again</b>.',
    ];
  } else if (kind === 'waiting') {
    title.textContent = 'Waiting for MIDI permission';
    body.innerHTML = 'If the browser shows a question about MIDI devices, press <b>Allow</b>. If nothing appears, press <b>Try again</b>.';
  } else if (kind === 'noports') {
    title.textContent = 'The browser can\'t see the synth';
    body.innerHTML = 'MIDI is allowed, but no MIDI devices are showing up.';
    list = [
      'Check the USB cable goes into the synth\'s USB socket (not a MIDI DIN socket) and the synth is switched on.',
      'Try another USB port or cable (some cables only charge and carry no data).',
      'Unplug and replug the synth, then press <b>Try again</b>. If it still isn\'t listed, restart the browser.',
    ];
  } else if (kind === 'pickport') {
    title.textContent = 'Pick the synth to send to';
    body.innerHTML = `MIDI devices are showing up, but none is chosen in <b>Send to</b>. Devices found: ${midi.outputs().map((p) => esc(p.name)).join(', ') || 'none'}.`;
    list = ['Choose the UB-Xa D in <b>Send to</b> (and in <b>Listen to</b>), then press <b>Test note</b>.'];
  }
  steps.innerHTML = list.map((s) => `<li>${s}</li>`).join('');
}

// When something is sent with no connection, say so instead of failing silently.
let warnedAt = 0;
function warnNotConnected() {
  if (midi.output) return;
  const now = Date.now();
  if (now - warnedAt < 2500) return;
  warnedAt = now;
  lcd('NOT CONNECTED', 'Nothing was sent');
  $('#conn-help').hidden = false;
  $('#conn-help').classList.remove('flash');
  void $('#conn-help').offsetWidth;
  $('#conn-help').classList.add('flash');
}
midi.onError = (err) => {
  log('info', `Sending failed: ${err.message || err}. Unplug and replug the synth, then press Try again.`);
  lcd('SEND FAILED', 'Replug the synth');
};
function rememberPorts() {
  save(LS_PORTS, { out: $('#sel-out').value, in: $('#sel-in').value, ch: state.channels.upper, lowerCh: state.channels.lower });
}

// The UB-Xa D is a USB class-compliant MIDI device: its USB port shows up by name,
// so the editor looks for it and picks it for both sending and listening.
const isSynthPort = (p) => /ub-?xa/i.test(p.name || '') || /behringer/i.test(p.manufacturer || '');
let synthWasFound = false;
async function connectMidi({ quiet = false } = {}) {
  if (!Midi.supported()) {
    setStatus('This browser has no Web MIDI', false);
    lcd('No Web MIDI', 'Use Chrome / Edge');
    log('info', 'Web MIDI needs Chrome, Edge or Opera on a computer.');
    showHelp('nomidi');
    return;
  }
  try {
    connectRefused = false;
    if (!midi.access) {
      await midi.connect();
      midi.onPortsChanged = () => { fillPorts(); announceSynth(); };
    }
    fillPorts();
    $('#btn-connect').textContent = 'Rescan';
    if (!quiet) log('info', `Found ${midi.outputs().length} output(s) and ${midi.inputs().length} input(s).`);
    announceSynth();
  } catch (err) {
    connectRefused = true;
    showHelp('refused');
    setStatus('MIDI access refused', false);
    lcd('MIDI blocked', 'Allow in browser');
    log('info', `MIDI access was refused: ${err.message || err}. Press “Connect USB MIDI” and allow it.`);
  }
}
function announceSynth() {
  const found = midi.outputs().some(isSynthPort);
  if (found && !synthWasFound) {
    setTimeout(() => scheduleNameRead(0), 400);
    log('info', `UB-Xa D found over USB: ${midi.output?.name || ''}`);
    lcd('UB-Xa D found', `USB ch ${state.channels[state.layer] + 1}`);
  } else if (!found && synthWasFound) {
    log('info', 'The UB-Xa D was unplugged or switched off.');
    lcd('UB-Xa D', 'Disconnected');
  }
  synthWasFound = found;
}
$('#btn-connect').addEventListener('click', () => connectMidi());
$('#help-retry').addEventListener('click', () => connectMidi());
$('#help-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    $('#help-copy').textContent = 'Address copied';
  } catch {
    prompt('Copy this address and open it in Chrome or Edge:', location.href);
  }
});

// A short middle C proves the cable, port and channel all work. If it sounds but knobs
// don't change the sound, the synth's own USB/MIDI settings are the thing to check.
$('#btn-test').addEventListener('click', () => {
  if (!midi.output) { warnNotConnected(); return; }
  midi.noteOn(60, 100);
  setTimeout(() => midi.noteOff(60), 500);
  lcd('Test note', `C4 on ch ${midi.channel + 1}`);
  log('info', `Sent a test note to “${midi.output.name}” on channel ${midi.channel + 1}. Heard it? The connection works. Heard nothing? Check the synth's Channel In Upper setting (Shift + 1) and its volume.`);
  const box = $('#conn-help');
  box.hidden = false;
  box.dataset.kind = 'synthside';
  $('#conn-help-title').textContent = 'Did the synth play a note?';
  $('#conn-help-body').innerHTML = 'If <b>yes</b>, the connection is fine. If knobs here still don\'t change the sound, check these settings on the synth:';
  $('#conn-help-steps').innerHTML = SYNTH_SIDE_STEPS.map((s) => `<li>${s}</li>`).join('');
  $('#help-copy').hidden = true;
});

// By default the synth only sends CCs (its knobs). Its buttons and Shift functions
// travel as NRPNs, which it doesn't send until "NRPN Tx" is on. The manual lists that
// setting as NRPN 9:11 (MidiUSBControl): NRPN Tx 1, NRPN Rx 2, CC Tx 4, CC Rx 8.
// The synth ships with Program Change Rx/Tx off, so it ignores patch changes from the editor.
// NRPN 9:9 (MidiLocalControl) bits: Local 1, DIN Rt 2, DIN Clock 4, USB Rt 8, USB Clock 16,
// Prog Change Rx 32, Prog Change Tx 64, Surface NRPN Tx 128. NRPN 9:11 (MidiUSBControl):
// NRPN Tx 1, NRPN Rx 2, CC Tx 4, CC Rx 8.
function enableSynthMidi({ surfaceNrpn = state.twoWay } = {}) {
  if (!midi.output) return false;
  if (state.synthMidiReady) return true;
  const was = midi.channel;
  midi.channel = state.channels.upper;
  midi.nrpn(9, 9, 0b01111111 | (surfaceNrpn ? 0b10000000 : 0));
  midi.nrpn(9, 11, 0b1111);
  midi.channel = was;
  state.synthMidiReady = true;
  state.justEnabled = true;
  log('info', 'Switched on the synth\'s Program Change Rx/Tx and USB CC/NRPN send and receive (its Shift + 1 menu), so it accepts patch changes from the editor.');
  return true;
}
$('#btn-sync').addEventListener('click', () => {
  if (!midi.output) { warnNotConnected(); return; }
  state.twoWay = true;
  state.synthMidiReady = false;
  enableSynthMidi({ surfaceNrpn: true });
  $('#btn-sync').classList.add('primary', 'on');
  lcd('Two-way sync on', 'Patch + panel');
  log('info', 'Two-way sync: the synth now sends its button presses, Shift functions and patch changes to the editor.');
});
$('#sel-out').addEventListener('change', (e) => { midi.selectOutput(e.target.value); rememberPorts(); updateStatus(); });
$('#sel-in').addEventListener('change', (e) => { midi.selectInput(e.target.value); rememberPorts(); });
const chSel = $('#sel-ch');
const chLowSel = $('#sel-ch-low');
for (let i = 0; i < 16; i++) {
  chSel.insertAdjacentHTML('beforeend', `<option value="${i}">${i + 1}</option>`);
  chLowSel.insertAdjacentHTML('beforeend', `<option value="${i}">${i + 1}</option>`);
}
chSel.value = String(state.channels.upper);
chLowSel.value = String(state.channels.lower);
midi.channel = state.channels[state.layer];
chSel.addEventListener('change', () => { state.channels.upper = Number(chSel.value); midi.channel = state.channels[state.layer]; rememberPorts(); lcdIdle(); });
chLowSel.addEventListener('change', () => { state.channels.lower = Number(chLowSel.value); midi.channel = state.channels[state.layer]; rememberPorts(); lcdIdle(); });

/* ---------------- programmer ---------------- */
$('#btn-shift').addEventListener('click', () => { state.shiftLatched = !state.shiftLatched; updateShift(); });
$('#btn-send-all').addEventListener('click', sendAll);

/* Synth-wide MIDI settings (manual's NRPN table: MidiChannelUpperRx 9:5, LowerRx 9:6,
   UpperTx 9:7, LowerTx 9:8 — channel 1 = 0; MidiSync 9:3 Internal 0 / USB 1 / DIN 2). */
// The synth only takes these on the channel it's listening on now, which may not be the
// one chosen in the editor, so they go out on every channel (same value each time).
function sendGlobal(lsb, value) {
  const was = midi.channel;
  for (let ch = 0; ch < 16; ch++) {
    midi.channel = ch;
    midi.nrpn(9, lsb, value);
  }
  midi.channel = was;
}
$('#btn-match-ch').addEventListener('click', () => {
  if (!midi.output) { warnNotConnected(); return; }
  const up = state.channels.upper;
  const lo = state.channels.lower;
  sendGlobal(5, up);
  sendGlobal(6, lo);
  sendGlobal(7, up);
  sendGlobal(8, lo);
  lcd('Synth channels', `Up ${up + 1}  Low ${lo + 1}`);
  log('info', `Set the synth to receive and send Upper on channel ${up + 1} and Lower on channel ${lo + 1}.`);
});
$('#sel-sync').addEventListener('change', (e) => {
  if (e.target.value === '') return;
  if (!midi.output) { warnNotConnected(); e.target.value = ''; return; }
  sendGlobal(3, Number(e.target.value));
  const label = e.target.selectedOptions[0].textContent;
  lcd('Clock source', label);
  log('info', `Arpeggiator and sequencer now follow the ${label} clock.`);
});

/* Compare: hear the stored version of the current patch, then go back to your edits.
   The synth reloads its stored patch on a program change; your edits are kept here and
   sent back when Compare is pressed again. */
function setCompareLed(on) {
  $('#btn-compare').classList.toggle('on', on);
  $('#btn-compare').setAttribute('aria-pressed', String(on));
}
function endCompare({ restore }) {
  if (!compare.on) return;
  compare.on = false;
  setCompareLed(false);
  if (restore && compare.edited) {
    if (state.layer !== compare.layer) selectLayer(compare.layer);
    for (const c of ALL_CONTROLS) if (c.id in compare.edited) setValue(c.id, compare.edited[c.id], { send: false, record: false, show: false });
    sendAll();
    lcd('Compare off', 'Your edits');
  }
  compare.edited = null;
}
$('#btn-compare').addEventListener('click', () => {
  if (compare.on) { endCompare({ restore: true }); return; }
  if (!midi.output) { warnNotConnected(); return; }
  if (!state.positionKnown) { lcd('Compare', 'Load a patch first'); return; }
  compare.on = true;
  compare.layer = state.layer;
  compare.edited = { ...state.patch };
  setCompareLed(true);
  enableSynthMidi();
  midi.channel = state.channels[state.layer];
  midi.program(Number(bankInp.value) || 0, (Number(progInp.value) || 1) - 1, state.bankStyle);
  lcd(presetLine(), 'Compare: stored');
  // with the layout learned, show the stored patch's settings while comparing
  if (patchMap && midi.sysex) {
    setTimeout(async () => {
      await readActiveName({ lower: state.layer === 'lower' });
      if (compare.on && nameReader.raw) applyPatchRaw(nameReader.raw, state.layer);
    }, 350);
  }
});
$('#btn-init').addEventListener('click', () => {
  newStep();
  for (const c of ALL_CONTROLS) setValue(c.id, c.def, { send: false, record: false });
  sendAll();
  lcd('Initial', 'Basic sound sent');
});
$('#btn-random').addEventListener('click', () => {
  if (isShift()) { $('#btn-init').click(); return; }
  newStep();
  for (const c of ALL_CONTROLS) {
    if (['volume', 'masterTune', 'balance', 'arpOn', 'arpHold', 'bendOsc2'].includes(c.id)) continue;
    if (c.section === 'Mod Matrix' || c.section === 'Voices' || c.section === 'Arpeggiator' || c.section === 'Sequencer' || c.section === 'Vintage') continue;
    let v;
    if (c.type === 'switch') v = Math.random() < 0.35 ? 127 : 0;
    else if (c.type === 'select') v = optionToValue(Math.floor(Math.random() * c.options.length), c.options.length);
    else v = Math.floor(Math.random() * 128);
    setValue(c.id, v, { send: false, record: false });
  }
  setValue('aSustain', Math.max(state.patch.aSustain, 80), { send: false, record: false });
  setValue('cutoff', Math.max(state.patch.cutoff, 45), { send: false, record: false });
  setValue('osc1Filter', 127, { send: false, record: false });
  sendAll();
});
$('#btn-undo').addEventListener('click', () => (isShift() ? redo() : undo()));
$('#btn-redo').addEventListener('click', redo);
$('#btn-learn').addEventListener('click', () => setLearning(!state.learning));
$('#btn-learn-off').addEventListener('click', () => setLearning(false));

const bankInp = $('#inp-bank');
const progInp = $('#inp-prog');
const clampInp = (inp, lo, hi) => { inp.value = String(Math.max(lo, Math.min(hi, Number(inp.value) || lo))); };
function recall() {
  clampInp(bankInp, 0, 3); clampInp(progInp, 1, 128);
  if (!midi.output) { warnNotConnected(); lcd(presetLine(), 'Not connected'); return; }
  enableSynthMidi();
  midi.channel = state.channels[state.layer];
  // short gap so the synth takes its new settings before the patch change arrives
  setTimeout(() => {
    midi.program(Number(bankInp.value), Number(progInp.value) - 1, state.bankStyle);
    state.positionKnown = true;
    state.activeName = '';
    markPanelStale();
    lcd(presetLine(), 'Patch loaded');
    if (!scan.running) scheduleNameRead();
  }, state.justEnabled ? 120 : 0);
  state.justEnabled = false;
}
const isShift = () => document.body.classList.contains('shift');
function stepPatch(d) {
  if (isShift()) {
    bankInp.value = String((Number(bankInp.value) + d + 4) % 4);
  } else {
    let p = Number(progInp.value) + d;
    let b = Number(bankInp.value);
    if (p > 128) { p = 1; b = (b + 1) % 4; }
    if (p < 1) { p = 128; b = (b + 3) % 4; }
    progInp.value = String(p);
    bankInp.value = String(b);
  }
  recall();
}
$('#btn-prog-send').addEventListener('click', recall);
$('#btn-prog-up').addEventListener('click', () => stepPatch(1));
$('#btn-prog-dn').addEventListener('click', () => stepPatch(-1));

// SELECT knob: turn to choose a patch number; it loads when you let go.
(() => {
  const el = $('#sel-knob');
  el.innerHTML = knobSvg();
  const rot = el.querySelector('.rot');
  let startY = 0, startP = 1, dragging = false, timer = 0;
  const show = (p) => {
    progInp.value = String(p);
    rot.setAttribute('transform', `rotate(${(p - 1) * 9} 32 32)`);
    lcd(presetLine(), 'Let go to load', { hold: true });
  };
  el.addEventListener('pointerdown', (e) => {
    dragging = true; startY = e.clientY; startP = Number(progInp.value) || 1;
    el.setPointerCapture(e.pointerId); e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const p = Math.max(1, Math.min(128, Math.round(startP + (startY - e.clientY) / 6)));
    if (String(p) !== progInp.value) show(p);
  });
  const end = () => { if (!dragging) return; dragging = false; recall(); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    show(Math.max(1, Math.min(128, (Number(progInp.value) || 1) + (e.deltaY < 0 ? 1 : -1))));
    clearTimeout(timer);
    timer = setTimeout(recall, 450);
  }, { passive: false });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); stepPatch(1); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); stepPatch(-1); }
    if (e.key === 'Enter') recall();
  });
})();

/* ---------------- MIDI map dialog ---------------- */
function esc(s) { return String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]); }
function renderMapTable() {
  const t = $('#map-table');
  let html = '<thead><tr><th>Section</th><th>Control</th><th>Message</th><th></th></tr></thead><tbody>';
  for (const c of ALL_CONTROLS) {
    let cellMsg;
    let note;
    if (c.msg.kind === 'cc') {
      const n = state.ccMap[c.id];
      cellMsg = `CC <input type="number" min="-1" max="127" value="${n}" data-id="${c.id}" aria-label="CC for ${esc(c.section)} ${esc(c.label)}" />${c.msg.lsb !== undefined && n === c.msg.cc ? ` <span class="muted">+ ${c.msg.lsb} fine</span>` : ''}`;
      note = n < 0 ? '<span class="warn">off</span>' : n === DEFAULT_CC[c.id] ? '<span class="ok">manual</span>' : '<span class="changed">changed</span>';
    } else {
      cellMsg = msgLabel(c);
      note = '<span class="ok">manual</span>';
    }
    html += `<tr><td>${esc(c.section)}</td><td>${esc(c.label)}</td><td>${cellMsg}</td><td>${note}</td></tr>`;
  }
  t.innerHTML = `${html}</tbody>`;
  t.querySelectorAll('input').forEach((inp) => inp.addEventListener('change', () => {
    const v = Math.max(-1, Math.min(127, Math.round(Number(inp.value))));
    state.ccMap[inp.dataset.id] = Number.isFinite(v) ? v : -1;
    save(LS_MAP, state.ccMap);
    renderMapTable();
  }));
}
$('#btn-map').addEventListener('click', () => { renderMapTable(); $('#dlg-map').showModal(); });
$('#map-reset').addEventListener('click', () => {
  state.ccMap = { ...DEFAULT_CC };
  save(LS_MAP, state.ccMap);
  renderMapTable();
});
function download(name, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function readJson(input, cb) {
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (!f) return;
    try { cb(JSON.parse(await f.text())); } catch { log('info', 'That file could not be read.'); }
    input.value = '';
  });
}
$('#map-export').addEventListener('click', () => download('ubxa-d-cc-map.json', state.ccMap));
readJson($('#map-import'), (data) => {
  for (const k of Object.keys(DEFAULT_CC)) if (Number.isInteger(data[k])) state.ccMap[k] = data[k];
  save(LS_MAP, state.ccMap);
  renderMapTable();
});

/* ---------------- sounds dialog ---------------- */
let library = load(LS_LIB, []);
function renderLibrary() {
  const ul = $('#lib-list');
  ul.innerHTML = '';
  if (!library.length) {
    ul.innerHTML = '<li class="muted">No saved sounds yet.</li>';
    return;
  }
  library.forEach((entry, i) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'lib-name';
    name.textContent = entry.name;
    const date = document.createElement('span');
    date.className = 'muted';
    date.textContent = new Date(entry.saved).toLocaleDateString();
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button'; loadBtn.className = 'pill small';
    if (entry.syx?.length) {
      // an exact copy of a synth patch: send it back whole into the synth's current patch
      name.textContent = `${entry.name}  ·  synth copy`;
      loadBtn.textContent = 'Send to synth';
      loadBtn.title = 'Puts this exact patch into the synth\'s current patch (press Write on the synth to keep it)';
      loadBtn.addEventListener('click', async () => {
        if (!midi.output) { warnNotConnected(); return; }
        loadBtn.disabled = true;
        const ok = await sendFile(entry.syx.map((m) => Uint8Array.from(m)), 'Upper Patch', (t) => { $('#lib-status').textContent = t; });
        loadBtn.disabled = false;
        if (ok) {
          if (entry.patch) for (const c of ALL_CONTROLS) if (c.id in entry.patch) setValue(c.id, entry.patch[c.id], { send: false, record: false });
          lcd('Patch sent', entry.name);
          $('#lib-status').textContent = `Sent “${entry.name}” to the synth. Press Write on the synth to store it in a memory slot.`;
        }
      });
    } else {
      loadBtn.textContent = 'Load & send';
      loadBtn.addEventListener('click', () => {
        newStep();
        for (const c of ALL_CONTROLS) if (c.id in entry.patch) setValue(c.id, entry.patch[c.id], { send: false, record: false });
        sendAll();
        lcd('Loaded', entry.name);
      });
    }
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'pill small danger'; del.textContent = 'Delete';
    del.addEventListener('click', () => {
      if (!confirm(`Delete “${entry.name}”?`)) return;
      library.splice(i, 1); save(LS_LIB, library); renderLibrary();
    });
    li.append(name, date, loadBtn, del);
    ul.append(li);
  });
}
// WRITE stores the current sound into the selected slot (like the synth's Write); SHIFT + WRITE opens Sounds.
$('#btn-library').addEventListener('click', () => {
  if (isShift()) { renderLibrary(); $('#dlg-lib').showModal(); return; }
  writeFromPanel();
});
$('#lib-save').addEventListener('click', () => {
  const name = $('#lib-name').value.trim() || `Sound ${library.length + 1}`;
  library.unshift({ name: name.slice(0, 16), saved: Date.now(), patch: { ...state.patch } });
  save(LS_LIB, library);
  $('#lib-name').value = '';
  renderLibrary();
  lcd('Saved', name);
});
$('#lib-export').addEventListener('click', () => download('ubxa-d-sounds.json', library));

// Exact copy of the synth's current patch (all its settings, not just the editor's knobs).
$('#lib-grab').addEventListener('click', async () => {
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { $('#lib-status').textContent = 'The browser didn\'t allow full MIDI control (SysEx).'; return; }
  $('#lib-status').textContent = 'Asking the synth for its current patch…';
  const lower = state.layer === 'lower';
  const res = await receiveFile(lower ? 'Lower Patch' : 'Upper Patch');
  if (!res) { $('#lib-status').textContent = 'The synth didn\'t send its patch.'; return; }
  const synthName = nameInPatch(res.raw) || state.activeName || `Patch ${library.length + 1}`;
  const name = ($('#lib-name').value.trim() || synthName).slice(0, 16);
  library.unshift({ name, saved: Date.now(), patch: { ...state.patch }, syx: res.messages.map((m) => Array.from(m)) });
  save(LS_LIB, library);
  $('#lib-name').value = '';
  renderLibrary();
  $('#lib-status').textContent = `Saved an exact copy of “${name}” from the synth.`;
  lcd('Saved from synth', name);
});
$('#lib-export-syx').addEventListener('click', () => {
  const entry = library.find((e) => e.syx?.length);
  if (!entry) { $('#lib-status').textContent = 'No synth copies saved yet.'; return; }
  const all = library.filter((e) => e.syx?.length);
  all.forEach((e, i) => setTimeout(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(toSyxBlob(e.syx.map((m) => Uint8Array.from(m))));
    a.download = `${e.name.replace(/[^\w\- ]+/g, '').trim() || 'patch'}.syx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, i * 300));
});
$('#lib-import-syx').addEventListener('change', async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  let added = 0;
  for (const f of files) {
    const msgs = messagesFromSyx(new Uint8Array(await f.arrayBuffer()));
    const d = decodeFileMessages(msgs);
    if (!d || !/Patch/.test(d.fileName)) continue;
    library.unshift({ name: (nameInPatch(d.raw) || f.name.replace(/\.syx$/i, '')).slice(0, 16), saved: Date.now(), patch: null, syx: msgs.map((m) => Array.from(m)) });
    added++;
  }
  save(LS_LIB, library);
  renderLibrary();
  $('#lib-status').textContent = added ? `Added ${added} patch file(s).` : 'No single-patch files found (bank files go in Patches › Open .syx file).';
});

/* ---------------- rename the current patch ---------------- */
// The patch name travels as NRPN 7:0-7:7, two letters per value (first << 7 | second),
// the same packing the synth uses inside a patch.
$('#rename-send').addEventListener('click', async () => {
  if (!midi.output) { warnNotConnected(); return; }
  const raw = $('#rename-input').value.replace(/[^\x20-\x7e]/g, '').slice(0, 16);
  if (!raw.trim()) return;
  // When the editor has a backup of the current slot, rename it in the synth's memory
  // directly (the way sending was confirmed to work), then check it.
  const bank = Number($('#inp-bank').value) || 0;
  const prog = Number($('#inp-prog').value) || 1;
  if (state.positionKnown && state.layer === 'upper' && midi.sysex && loadSlots(bank)[prog]) {
    if (!confirm(`Rename ${bankLetter(bank)}${pad3(prog)} “${presetName(bank, prog) || 'patch'}” to “${raw.trim()}” on the synth?\n\nOnly the name changes, straight into the synth's memory (no need to press Write). Unsaved edits on the synth are replaced by the stored patch.`)) return;
    $('#rename-send').disabled = true;
    try {
      const ok = await sendPatchAndCheck(bank, prog, prog, raw);
      if (ok) {
        $('#rename-input').value = '';
        state.activeName = raw.trim();
        lcd(presetLine(), 'Renamed');
      }
    } finally { $('#rename-send').disabled = false; renderPatches(); }
    return;
  }
  // No backup of this slot yet: rename the edit buffer; Write on the synth keeps it.
  const name = raw.padEnd(16, ' ');
  midi.channel = state.channels[state.layer];
  for (let k = 0; k < 8; k++) midi.nrpn(7, k, (name.charCodeAt(2 * k) << 7) | name.charCodeAt(2 * k + 1));
  state.activeName = raw.trim();
  if (state.positionKnown && state.layer === 'upper') {
    savePatchName(Number($('#inp-bank').value) || 0, Number($('#inp-prog').value) || 1, raw.trim());
  }
  lcd(presetLine(), 'Renamed: Write!');
  $('#read-status').textContent = `Renamed the current patch to “${raw.trim()}”. Press Write on the synth to keep it in its memory slot.`;
  renderPatches();
});
readJson($('#lib-import'), (data) => {
  if (!Array.isArray(data)) return;
  const ok = data.filter((e) => e && typeof e.name === 'string' && ((e.patch && typeof e.patch === 'object') || Array.isArray(e.syx)));
  library = [...ok, ...library];
  save(LS_LIB, library);
  renderLibrary();
});

/* ---------------- keyboard ---------------- */
const KEY_MAP = ['a', 'w', 's', 'e', 'd', 'f', 't', 'g', 'y', 'h', 'u', 'j', 'k'];
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const keysEl = $('#keys');
const held = new Map();
const base = () => 12 * (state.octave + 1);

function renderKeys() {
  keysEl.innerHTML = '';
  for (let i = 0; i < 37; i++) {
    const n = base() + i;
    const black = [1, 3, 6, 8, 10].includes(n % 12);
    const k = document.createElement('button');
    k.type = 'button';
    k.className = `key ${black ? 'black' : 'white'}`;
    k.dataset.note = String(n);
    k.setAttribute('aria-label', `${NAMES[n % 12]}${Math.floor(n / 12) - 1}`);
    if (!black && n % 12 === 0) k.innerHTML = `<span>C${Math.floor(n / 12) - 1}</span>`;
    keysEl.append(k);
  }
  $('#oct-label').textContent = `C${state.octave}`;
}
function noteOn(n) {
  if (held.has(n)) return;
  midi.noteOn(n, Number($('#inp-vel').value));
  const el = keysEl.querySelector(`[data-note="${n}"]`);
  el?.classList.add('down');
  held.set(n, el);
}
function noteOff(n) {
  if (!held.has(n)) return;
  midi.noteOff(n);
  held.get(n)?.classList.remove('down');
  held.delete(n);
}
keysEl.addEventListener('pointerdown', (e) => {
  const k = e.target.closest('.key');
  if (!k) return;
  k.releasePointerCapture?.(e.pointerId);
  noteOn(Number(k.dataset.note));
});
keysEl.addEventListener('pointerover', (e) => {
  if (e.buttons !== 1) return;
  const k = e.target.closest('.key');
  if (k) noteOn(Number(k.dataset.note));
});
keysEl.addEventListener('pointerout', (e) => {
  const k = e.target.closest('.key');
  if (k) noteOff(Number(k.dataset.note));
});
window.addEventListener('pointerup', () => { for (const n of [...held.keys()]) noteOff(n); });
function shiftOct(d) {
  for (const n of [...held.keys()]) noteOff(n);
  state.octave = Math.max(0, Math.min(7, state.octave + d));
  renderKeys();
  lcd('Transpose', `Keys start at C${state.octave}`);
}

const typing = (e) => e.target.matches?.('input, select, textarea');
window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift' && !typing(e)) { state.shiftHeld = true; updateShift(); return; }
  if ((e.ctrlKey || e.metaKey) && !typing(e) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !typing(e) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (typing(e) || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  const i = KEY_MAP.indexOf(e.key.toLowerCase());
  if (i >= 0) noteOn(base() + i);
  if (e.key.toLowerCase() === 'z') shiftOct(-1);
  if (e.key.toLowerCase() === 'x') shiftOct(1);
});
window.addEventListener('keyup', (e) => {
  if (e.key === 'Shift') { state.shiftHeld = false; updateShift(); return; }
  const i = KEY_MAP.indexOf(e.key.toLowerCase());
  if (i >= 0) noteOff(base() + i);
});
window.addEventListener('blur', () => { state.shiftHeld = false; updateShift(); });

/* ---------------- wheels ---------------- */
function makeWheel(el, { spring, onChange }) {
  const thumb = el.querySelector('.wheel-thumb');
  let value = spring ? 0.5 : 0;
  let dragging = false;
  const draw = () => {
    thumb.style.top = `${(1 - value) * 100}%`;
    el.setAttribute('aria-valuenow', String(Math.round(value * 127)));
  };
  const fromEvent = (e) => {
    const r = el.getBoundingClientRect();
    value = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height));
    draw();
    onChange(value);
  };
  el.addEventListener('pointerdown', (e) => { dragging = true; el.setPointerCapture(e.pointerId); fromEvent(e); e.preventDefault(); });
  el.addEventListener('pointermove', (e) => { if (dragging) fromEvent(e); });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    if (spring) { value = 0.5; draw(); onChange(value); }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowUp' ? 0.05 : e.key === 'ArrowDown' ? -0.05 : 0;
    if (!step) return;
    e.preventDefault();
    value = Math.max(0, Math.min(1, value + step));
    draw();
    onChange(value);
  });
  draw();
}
makeWheel($('#wheel-bend'), { spring: true, onChange: (v) => midi.bend(Math.round(v * 16383) - 8192) });
makeWheel($('#wheel-mod'), { spring: false, onChange: (v) => midi.cc(1, Math.round(v * 127)) });

/* ---------------- settings pages (the synth's Shift + 1..4 menus) ---------------- */
function openPanelDialog(id) {
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  const d = $(`#${id}`);
  if (!d) return;
  d.showModal();
  lcd(d.dataset.title || 'Settings', 'Esc to close');
}
document.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openPanelDialog(b.dataset.open)));
document.querySelectorAll('dialog').forEach((d) => d.addEventListener('close', lcdIdle));
$('#help-close')?.addEventListener('click', () => { $('#conn-help').hidden = true; });

/* ---------------- patch browser + reading names from the synth ---------------- */
let browseBank = 0;
const LS_DUMP = (b) => `ubxad.bankdump.v1.${b}`;
// The synth sends stored patches one by one as files named "PatchX A001" … "PatchX D128";
// a bank backup is the set of those files, kept per slot.
const LS_SLOTS = (b) => `ubxad.bankslots.v1.${b}`;
function loadSlots(b) {
  try { return JSON.parse(localStorage.getItem(LS_SLOTS(b))) || {}; } catch { return {}; }
}
function storeSlot(b, slot, msgs) {
  const s = loadSlots(b);
  s[slot] = msgs.map((m) => Array.from(m));
  try { localStorage.setItem(LS_SLOTS(b), JSON.stringify(s)); } catch { log('info', 'The bank backup is too big to keep in this browser; save it as a .syx file.'); }
}
function loadDump(b) {
  const s = loadSlots(b);
  const slots = Object.keys(s).map(Number).sort((x, y) => x - y);
  if (slots.length) return slots.flatMap((k) => s[k].map((m) => Uint8Array.from(m)));
  try { return (JSON.parse(localStorage.getItem(LS_DUMP(b))) || []).map((m) => Uint8Array.from(m)); } catch { return []; }
}
// Split a run of transfers into separate files (each starts with a header message).
function splitFiles(msgs) {
  const files = [];
  for (const m of msgs) {
    if (isFileHeader(Array.from(m))) files.push([m]);
    else if (files.length) files[files.length - 1].push(m);
  }
  return files;
}
const PATCHX = /^PatchX ([A-D])(\d{1,3})$/;
const pad3 = (n) => String(n).padStart(3, '0');

// One-time fix: backups received before 8 Dec were filed by the synth's file number
// (which starts at 000) instead of the slot (which starts at 1), so names sat one place
// early. Re-file them one slot later and take each name from its own patch data.
(function fixSlotNumbering() {
  if (localStorage.getItem('ubxad.slotfix.v1')) return;
  for (let b = 0; b < 4; b++) {
    const old = loadSlots(b);
    const keys = Object.keys(old).map(Number);
    if (!keys.length) continue;
    const fixed = {};
    const names = Array.from({ length: 128 }, (_, i) => presetName(b, i + 1));
    if (keys.length >= 64) names[0] = ''; // slot 1's old name belonged to patch 2
    for (const k of keys) {
      const msgs = old[k].map((m) => Uint8Array.from(m));
      const d = decodeFileMessages(msgs);
      const px = d && PATCHX.exec(d.fileName);
      const slot = px ? Number(px[2]) + 1 : k + 1;
      if (slot < 1 || slot > 128) continue;
      fixed[slot] = old[k];
      const nm = d ? nameInPatch(d.raw) : '';
      names[slot - 1] = nm || names[slot - 1];
    }
    try { localStorage.setItem(LS_SLOTS(b), JSON.stringify(fixed)); } catch { /* full */ }
    saveBankNames(b, names);
  }
  localStorage.setItem('ubxad.slotfix.v1', '1');
})();
function storeDump(b, msgs) {
  try { localStorage.setItem(LS_DUMP(b), JSON.stringify(msgs.map((m) => Array.from(m)))); } catch { log('info', 'The backup was too big to keep in this browser; save it as a .syx file instead.'); }
}

function renderPatches() {
  const grid = $('#patch-grid');
  const curBank = Number($('#inp-bank').value) || 0;
  const curProg = Number($('#inp-prog').value) || 1;
  document.querySelectorAll('.bank-tab').forEach((t) => t.setAttribute('aria-selected', String(Number(t.dataset.bank) === browseBank)));
  $('#bank-src').textContent = `Bank ${'ABCD'[browseBank]}: ${bankSource(browseBank)}`;
  $('#read-box').classList.toggle('needed', !bankIsRead(browseBank));
  renderReadDiag();
  $('#read-bank-name').textContent = `Bank ${'ABCD'[browseBank]}`;
  document.querySelectorAll('.xfer-bank').forEach((s) => { s.textContent = `Bank ${'ABCD'[browseBank]}`; });
  grid.innerHTML = '';
  for (let p = 1; p <= 128; p++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `patch-item${browseBank === curBank && p === curProg ? ' current' : ''}`;
    b.setAttribute('role', 'listitem');
    const name = presetName(browseBank, p);
    b.innerHTML = `<b>${'ABCD'[browseBank]}${String(p).padStart(3, '0')}</b><span></span>`;
    b.lastChild.textContent = name || '—';
    b.addEventListener('click', () => {
      $('#inp-bank').value = String(browseBank);
      $('#inp-prog').value = String(p);
      recall();
      renderPatches();
    });
    grid.append(b);
  }
  const hasDump = loadDump(browseBank).length > 0;
  $('#dump-export').disabled = !hasDump;
  $('#dump-send').disabled = !hasDump;
}
document.querySelectorAll('.bank-tab').forEach((t) => t.addEventListener('click', () => { browseBank = Number(t.dataset.bank); renderPatches(); }));

// The Patches page is split into tabs: Synth banks · Patch files · Tools.
function showPane(name) {
  document.querySelectorAll('#dlg-patches .pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
  document.querySelectorAll('#dlg-patches .pane-tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.pane === name)));
}
document.querySelectorAll('#dlg-patches .pane-tab').forEach((t) => t.addEventListener('click', () => showPane(t.dataset.pane)));
$('#lcd').addEventListener('click', () => { browseBank = Number($('#inp-bank').value) || 0; openPanelDialog('dlg-patches'); renderPatches(); });
$('#lcd').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#lcd').click(); } });
document.querySelector('[data-open="dlg-patches"]').addEventListener('click', () => { browseBank = Number($('#inp-bank').value) || 0; renderPatches(); });

// Collect SysEx messages; a dump is finished after a short quiet spell.
let sysexBuf = [];
let lastDump = null;
let lastReceived = null; // { at, info }

// What stands between the synth's bank dump and the editor, in plain words.
function renderReadDiag() {
  const ul = $('#read-diag');
  if (!ul) return;
  const item = (ok, text) => `<li class="${ok ? 'ok' : 'warn'}">${ok ? '✓' : '✗'} ${text}</li>`;
  const rows = [];
  rows.push(item(Boolean(midi.access), midi.access ? 'MIDI is allowed in this browser' : 'MIDI isn\'t connected yet (USB / MIDI › Connect)'));
  rows.push(item(Boolean(midi.sysex), midi.sysex
    ? 'Full MIDI control (SysEx) is allowed, so bank data can come in'
    : 'Full MIDI control (SysEx) is <b>not</b> allowed, so the browser throws bank data away. Click the icon left of the address bar › Site settings › MIDI devices › Allow, then reload.'));
  rows.push(item(Boolean(midi.input), midi.input
    ? `Listening to “${esc(midi.input.name)}”`
    : 'Not listening to any port: pick the synth in USB / MIDI › Listen to'));
  const listened = [midi.input, ...(midi.extraInputs || [])].filter(Boolean);
  if (listened.length > 1) rows.push(item(true, `Also listening to: ${listened.slice(1).map((p) => `“${esc(p.name)}”`).join(', ')}`));
  const stats = Object.entries(midi.stats || {});
  if (stats.length) {
    for (const [name, st] of stats) {
      const ago = Math.round((Date.now() - st.last) / 1000);
      rows.push(`<li class="muted">From “${esc(name)}”: ${st.count} message(s), ${st.sysex} of them bank/SysEx data, last ${ago}s ago</li>`);
    }
  } else {
    rows.push(item(false, 'Nothing at all has arrived from the synth yet. Turn a knob on the synth: if this stays empty, the synth isn\'t sending to USB (Shift + 1 › USB Control › CC Tx on).'));
  }
  if (lastReceived) {
    const ago = Math.round((Date.now() - lastReceived.at) / 1000);
    rows.push(item(true, `Last data from the synth ${ago}s ago: ${esc(lastReceived.info.text)}`));
    if (lastReceived.info.samples.length) rows.push(`<li class="muted">Text found in it: ${lastReceived.info.samples.map(esc).join(' · ')}</li>`);
  } else {
    rows.push(item(false, 'No bank data has arrived from the synth yet in this session. If knob moves show up above but the bank doesn\'t, the synth may send its dump out of the 5-pin MIDI OUT socket only: connect MIDI OUT to a USB MIDI interface, pick it in “Listen to”, and send the bank again.'));
  }
  ul.innerHTML = rows.join('');
}
function lcdIdleSoon() { setTimeout(() => { if (!$('#dlg-patches').open) lcdIdle(); }, 3000); }
let sysexTimer = 0;
let listening = false;
function onSysex(bytes) {
  sysexBuf.push(Uint8Array.from(bytes));
  const total = sysexBuf.reduce((n, m) => n + m.length, 0);
  $('#read-status').textContent = `Receiving… ${total.toLocaleString()} bytes`;
  clearTimeout(sysexTimer);
  sysexTimer = setTimeout(finishDump, 1500);
}
function finishDump() {
  const msgs = sysexBuf;
  sysexBuf = [];
  const total = msgs.reduce((n, m) => n + m.length, 0);
  lastReceived = { at: Date.now(), info: describeDump(msgs) };
  log('info', `Bank data received: ${lastReceived.info.text}`);
  log('in', `SysEx dump: ${msgs.length} message(s), ${total} bytes`);
  // The editor always listens: a dump arriving without the Patches page open goes to the
  // bank of the patch that's selected now.
  if (!$('#dlg-patches').open) browseBank = Number($('#inp-bank').value) || 0;
  listening = false;
  $('#read-box').classList.remove('listening');
  $('#read-listen').textContent = 'Listen';
  const bankRes = namesFromDump(msgs, 128);
  if (bankRes.names) {
    storeDump(browseBank, msgs);
    lastDump = { msgs, names: bankRes.names };
    saveBankNames(browseBank, bankRes.names);
    const n = bankRes.names.filter(Boolean).length;
    $('#read-status').textContent = `Read ${n} names into Bank ${'ABCD'[browseBank]}.`;
    $('#move-box').hidden = false;
    lcd(`Bank ${'ABCD'[browseBank]} read`, `${n} names`);
    log('info', `Read ${n} patch names from the synth into Bank ${'ABCD'[browseBank]}. If it was a different bank, open Patches and use “It was bank…”.`);
  } else {
    const one = namesFromDump(msgs, 1);
    if (one.names && one.names[0]) {
      const bank = Number($('#inp-bank').value) || 0;
      const prog = Number($('#inp-prog').value) || 1;
      savePatchName(bank, prog, one.names[0]);
      $('#read-status').textContent = `Read this patch's name: ${one.names[0]}`;
      lcd(presetLine(), 'Name read');
    } else {
      storeDump(browseBank, msgs);
      $('#read-status').textContent = 'Got data from the synth, but couldn\'t find patch names in it. Press “Save bank backup (.syx)” and send me the file so I can teach the editor this format.';
      log('info', `Couldn't pick out names from the dump (best guess named ${Math.round(bankRes.quality * 100)}%). Send me the saved .syx file and I can adjust the reader.`);
    }
  }
  renderPatches();
  lcdIdleSoon();
}
$('#read-listen').addEventListener('click', () => {
  if (!midi.input) { $('#read-status').textContent = 'Pick the synth in “Listen to” (USB / MIDI) first.'; return; }
  if (midi.access && !midi.sysex) {
    $('#read-status').textContent = 'The browser didn\'t allow SysEx. Reload the page and allow full MIDI control when asked.';
    return;
  }
  listening = !listening;
  sysexBuf = [];
  $('#read-box').classList.toggle('listening', listening);
  $('#read-listen').textContent = listening ? 'Stop listening' : 'Listen';
  $('#read-status').textContent = listening ? `Waiting for Bank ${'ABCD'[browseBank]} from the synth…` : '';
  if (listening) lcd('Waiting for', `Bank ${'ABCD'[browseBank]} dump`, { hold: true });
  else lcdIdle();
});
/* ---------------- bank transfers over the synth's file protocol ---------------- */
// Receiving: the synth sends a header, numbered packets and an end marker, and waits for
// an answer after each. Sending: the editor does the same and waits for the synth's answers.
const xfer = { active: false, receiver: new FileReceiver(), resolve: null, idle: 0, bank: null };
let hsWaiter = null; // answers from the synth while sending
const bankLetter = (b) => 'ABCD'[b];
const setStatus2 = (t) => { $('#read-status').textContent = t; };

function finishTransfer(ok) {
  clearTimeout(xfer.idle);
  xfer.active = false;
  const r = xfer.resolve;
  xfer.resolve = null;
  const rec = xfer.receiver;
  if (!ok || !rec.raw) {
    if (rec.header || xfer.bank !== null) setStatus2(`Transfer didn't finish: ${rec.error || 'the synth stopped sending'}.`);
    r?.(null);
    return;
  }
  const msgs = rec.messages.slice();
  if (/^(Upper|Lower) Patch/.test(rec.fileName)) {
    // a single patch (for the Sounds library): hand it back, don't file it as a bank
    log('in', `Received ${rec.fileName} (${rec.raw.length} bytes)`);
    r?.({ fileName: rec.fileName, raw: rec.raw, messages: msgs });
    return;
  }
  // remember how the synth ends a transfer: which number it puts in the end message
  // relative to its packet count, and its own device id (used when sending back)
  if (rec.endBytes) {
    endStyle.offset = ((rec.endBytes[4] - (rec.packets & 127)) + 128) % 128;
    endStyle.dev = rec.endBytes[2];
    endStyle.example = hexOf(rec.endBytes);
    save('ubxad.endstyle', endStyle);
  }
  const px = PATCHX.exec(rec.fileName);
  if (px) {
    // one stored patch ("PatchX A127"): keep it in that bank's backup and take its name
    const bank = 'ABCD'.indexOf(px[1]);
    const slot = Number(px[2]) + 1; // the synth counts slots from 000
    storeSlot(bank, slot, msgs);
    const name = nameInPatch(rec.raw);
    if (name) savePatchName(bank, slot, name);
    lastReceived = { at: Date.now(), info: describeDump(msgs) };
    log('in', `Received ${px[1]}${pad3(slot)} “${name}” (${rec.raw.length} bytes)`);
    if (!bankRx.running) {
      setStatus2(`Received patch ${px[1]}${pad3(slot)} “${name || '?'}” (${rec.raw.length} bytes); kept in the Bank ${px[1]} backup.`);
      lcd(`${px[1]}${pad3(slot)} ${name}`, 'From the synth');
      browseBank = bank;
      clearTimeout(xfer.renderSoon);
      xfer.renderSoon = setTimeout(renderPatches, 200); // a menu bank dump sends 128 of these in a row
      lcdIdleSoon();
    }
    r?.({ fileName: rec.fileName, raw: rec.raw, name, bank, slot, messages: msgs });
    return;
  }
  const m = /^Bank ([A-D])/.exec(rec.fileName);
  const bank = m ? 'ABCD'.indexOf(m[1]) : (xfer.bank ?? browseBank);
  storeDump(bank, msgs);
  const names = namesInBank(rec.raw);
  if (names) saveBankNames(bank, names);
  const total = msgs.reduce((n, x) => n + x.length, 0);
  lastReceived = { at: Date.now(), info: describeDump(msgs) };
  setStatus2(`Received “${rec.fileName}”: ${rec.raw.length.toLocaleString()} bytes in ${msgs.length} packets${names ? `, ${names.filter(Boolean).length} patch names` : ''}. Saved as the Bank ${bankLetter(bank)} backup.`);
  log('in', `Received ${rec.fileName} (${total} bytes of SysEx)`);
  lcd(`${rec.fileName}`, names ? `${names.filter(Boolean).length} names` : 'Received');
  browseBank = bank;
  renderPatches();
  lcdIdleSoon();
  r?.({ fileName: rec.fileName, raw: rec.raw, names, bank });
}
function feedTransfer(bytes) {
  if (!xfer.active) {
    // a transfer the synth started from its own menu
    xfer.active = true;
    xfer.bank = null;
    xfer.receiver.reset();
    setStatus2('Receiving from the synth…');
  }
  const reply = xfer.receiver.feed(bytes);
  if (reply) sendQuiet(reply);
  if (xfer.receiver.header) setStatus2(`Receiving “${xfer.receiver.fileName}”… ${xfer.receiver.packets} packets`);
  clearTimeout(xfer.idle);
  if (xfer.receiver.complete) { finishTransfer(!xfer.receiver.error); return; }
  xfer.idle = setTimeout(() => finishTransfer(false), 4000);
}
// Receive a whole bank by asking for its 128 stored patches one at a time ("PatchX A001" …).
// This doesn't change the patch the synth is playing.
const bankRx = { running: false, stop: false, style: load('ubxad.patchxstyle', 'pad') };
const patchFileName = (bank, slot, style = bankRx.style) => `PatchX ${bankLetter(bank)}${style === 'pad' ? pad3(slot - 1) : slot - 1}`; // slot 1 = file 000
async function receiveStoredPatch(bank, slot) {
  const accept = (n) => PATCHX.test(n);
  let res = await receiveFile(patchFileName(bank, slot), { accept, timeout: 2500 });
  if (!res && slot === 1) {
    // first time: try the other way of writing the number ("A1" instead of "A001")
    const other = bankRx.style === 'pad' ? 'plain' : 'pad';
    res = await receiveFile(patchFileName(bank, slot, other), { accept, timeout: 2500 });
    if (res) { bankRx.style = other; save('ubxad.patchxstyle', other); }
  }
  if (!res) { await sleep(200); res = await receiveFile(patchFileName(bank, slot), { accept, timeout: 2500 }); }
  return res;
}
async function receiveBank(bank) {
  if (!midi.output || !midi.sysex) return null;
  bankRx.running = true;
  bankRx.stop = false;
  $('#scan-stop').hidden = false;
  let got = 0;
  let named = 0;
  const L = bankLetter(bank);
  try {
    for (let slot = 1; slot <= 128 && !bankRx.stop; slot++) {
      const res = await receiveStoredPatch(bank, slot);
      if (!res) {
        if (slot === 1) return null; // the synth doesn't answer requests like this
        continue;
      }
      got++;
      if (res.name) named++;
      setStatus2(`Receiving Bank ${L}: ${slot} of 128${res.name ? ` — ${res.name}` : ''}`);
      lcd(`Receiving ${L}${pad3(slot)}`, res.name || '', { hold: true });
      if (slot % 8 === 0) renderPatches();
    }
  } finally {
    bankRx.running = false;
    $('#scan-stop').hidden = true;
  }
  browseBank = bank;
  setStatus2(`${bankRx.stop ? 'Stopped: received' : 'Received'} ${got} of 128 patches from Bank ${L} (${named} names). Kept as the Bank ${L} backup.`);
  renderPatches();
  lcdIdleSoon();
  return { got, named, bank, names: named ? true : null };
}
// Ask the synth for a file ("Upper Patch", "PatchX A001", …) and resolve when it has arrived.
function receiveFile(want, { accept = (n) => n === want, bank = null, timeout = 4000 } = {}) {
  if (!midi.output || !midi.sysex) return Promise.resolve(null);
  xfer.receiver.reset({ accept: (n) => n === want || accept(n) });
  xfer.active = true;
  xfer.bank = bank;
  return new Promise((resolve) => {
    xfer.resolve = resolve;
    xfer.idle = setTimeout(() => finishTransfer(false), timeout);
    sendQuiet(fileRequest(want));
    if (!bankRx.running) setStatus2(`Asked the synth for ${want}…`);
    log('out', `Asked the synth to send ${want}`);
  });
}
// One button per bank, plus "All banks" (A to D one after another).
function setRxButtons(disabled) {
  document.querySelectorAll('.bank-rx, #bank-receive').forEach((b) => { b.disabled = disabled; });
}
async function receiveBanks(banks) {
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { setStatus2('The browser didn\'t allow full MIDI control (SysEx).'); return; }
  if (bankRx.running || scan.running) return;
  setRxButtons(true);
  const done = [];
  try {
    for (const b of banks) {
      browseBank = b;
      renderPatches();
      const res = await receiveBank(b);
      if (!res) {
        setStatus2(`The synth didn't answer the request for Bank ${bankLetter(b)}. Send it from the synth instead: Shift + Compare › Sysex Data Dump › Bank ${bankLetter(b)} — the editor catches every patch.`);
        return;
      }
      done.push(`${bankLetter(b)}: ${res.got} patches`);
      if (bankRx.stop) break;
    }
    if (banks.length > 1) setStatus2(`Received ${done.join(' · ')}. Kept as backups with their names.`);
  } finally { setRxButtons(false); }
}
document.querySelectorAll('.bank-rx').forEach((btn) => btn.addEventListener('click', () => receiveBanks([Number(btn.dataset.bank)])));

// Send one stored patch to a slot, then read that slot back and compare byte for byte.
const sameBytes = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
// Write the sound the synth is playing now (its edit buffer, which holds every change made
// from the editor) into a stored slot: fetch it, optionally rename it, send it to the slot,
// read the slot back to check, then select it.
async function writeCurrentToSlot(bank, slot, newName = '') {
  const L = bankLetter(bank);
  const say = (t) => { setStatus2(t); lcd('Write', t.slice(0, 16)); };
  setStatus2('Fetching the current sound from the synth…');
  const cur = await receiveFile(state.layer === 'lower' ? 'Lower Patch' : 'Upper Patch');
  if (!cur) { say('The synth didn\'t send its current sound, so nothing was written.'); return false; }
  let msgs = cur.messages.map((m) => Uint8Array.from(m));
  let raw = cur.raw;
  if (newName.trim()) {
    const renamed = renamePatchFile(msgs, newName);
    if (renamed) { msgs = renamed.messages.map((m) => Uint8Array.from(m)); raw = renamed.raw; }
  }
  const name = nameInPatch(raw) || newName || 'patch';
  const ok = await sendFile(msgs, patchFileName(bank, slot), (t) => setStatus2(t));
  if (!ok) return false;
  await sleep(300);
  const back = await receiveStoredPatch(bank, slot); // files the new backup and name
  if (!back) { setStatus2(`Wrote “${name}” to ${L}${pad3(slot)}, but couldn't read it back to check.`); return false; }
  const match = sameBytes(raw, back.raw);
  bankInp.value = String(bank);
  progInp.value = String(slot);
  recall();
  setStatus2(match
    ? `✓ Wrote the current sound as “${name}” to ${L}${pad3(slot)}; read back identical. Now playing ${L}${pad3(slot)}.`
    : `Wrote to ${L}${pad3(slot)}, but it reads back slightly different (${raw.length} vs ${back.raw.length} bytes, named “${back.name || '?'}”). Listen to check it.`);
  lcd(`${L}${pad3(slot)} ${name}`, match ? 'Written' : 'Written (check)');
  log('info', `Wrote current sound “${name}” to ${L}${pad3(slot)}: ${match ? 'verified' : 'differs on read-back'}`);
  return match;
}
async function writeFromPanel() {
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { lcd('Write', 'SysEx not allowed'); return; }
  if (!state.positionKnown) { lcd('Write: pick slot', 'Select a patch'); return; }
  if (bankRx.running || scan.running) return;
  const bank = Number(bankInp.value) || 0;
  const slot = Number(progInp.value) || 1;
  const L = bankLetter(bank);
  const current = presetName(bank, slot) || state.activeName || '';
  const name = prompt(`Write the current sound to ${L}${pad3(slot)}?\nThis replaces the patch stored there${current ? ` (“${current}”)` : ''}.\n\nName (16 letters):`, current);
  if (name === null) return;
  await writeCurrentToSlot(bank, slot, name.trim() === current.trim() ? '' : name);
  renderPatches();
}
$('#write-here').addEventListener('click', async () => {
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { setStatus2('The browser didn\'t allow full MIDI control (SysEx).'); return; }
  if (bankRx.running || scan.running) return;
  const to = Math.max(1, Math.min(128, Number($('#send-to').value) || 1));
  const toBank = $('#send-to-bank').value === '' ? browseBank : Number($('#send-to-bank').value);
  const dst = `${bankLetter(toBank)}${pad3(to)}`;
  const newName = $('#send-name').value.replace(/[^\x20-\x7e]/g, '').slice(0, 16).trim();
  const there = presetName(toBank, to) || 'the patch there';
  if (!confirm(`Write the sound the synth is playing now${newName ? ` as “${newName}”` : ''} to ${dst}?\n\nThis replaces “${there}” in ${dst}.`)) return;
  $('#write-here').disabled = true;
  try {
    const ok = await writeCurrentToSlot(toBank, to, newName);
    if (ok) $('#send-name').value = '';
  } finally { $('#write-here').disabled = false; renderPatches(); }
});

/* ---------------- patch files (.syx): browse, try, write, send ---------------- */
// Opened files stay in memory for this session (a bank file is ~128 KB, too big to keep many
// in the browser's storage). Each patch keeps its own transfer messages.
const libFiles = [];
const fileView = { file: -1, pick: -1 };
const fileSay = (t) => { $('#file-status').textContent = t; };

function readPatchFile(name, bytes) {
  const msgs = messagesFromSyx(bytes);
  const patches = [];
  for (const fm of splitFiles(msgs)) {
    const d = decodeFileMessages(fm);
    if (!d) continue;
    const px = PATCHX.exec(d.fileName);
    patches.push({
      slot: px ? Number(px[2]) + 1 : patches.length + 1,
      bankHint: px ? px[1] : '',
      name: nameInPatch(d.raw) || d.fileName,
      msgs: fm,
      raw: d.raw,
    });
  }
  return { title: name.replace(/\.syx$/i, ''), patches };
}
async function openPatchFiles(list) {
  const files = [...list].filter((f) => /\.syx$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
  if (!files.length) { fileSay('No .syx files there.'); return; }
  let added = 0;
  let empty = [];
  for (const f of files) {
    const pf = readPatchFile(f.name, new Uint8Array(await f.arrayBuffer()));
    if (!pf.patches.length) { empty.push(f.name); continue; }
    libFiles.push(pf);
    added++;
  }
  if (added) fileView.file = libFiles.length - added;
  fileView.pick = -1;
  renderFileList();
  fileSay(`Opened ${added} file(s)${empty.length ? `; couldn't read ${empty.join(', ')}` : ''}.`);
}
function renderFileList() {
  const sel = $('#lib-file-sel');
  sel.innerHTML = libFiles.length ? '' : '<option value="">— none opened —</option>';
  libFiles.forEach((f, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = `${f.title} (${f.patches.length})`;
    sel.append(o);
  });
  if (fileView.file >= 0) sel.value = String(fileView.file);
  renderFileGrid();
}
function renderFileGrid() {
  const grid = $('#file-grid');
  grid.innerHTML = '';
  const f = libFiles[fileView.file];
  const has = Boolean(f);
  $('#file-send-all').disabled = !has;
  if (!f) { updateFilePick(); return; }
  f.patches.forEach((p, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `patch-item${i === fileView.pick ? ' current' : ''}`;
    b.setAttribute('role', 'listitem');
    b.innerHTML = `<b>${pad3(p.slot)}</b><span></span>`;
    b.lastChild.textContent = p.name;
    b.addEventListener('click', () => { fileView.pick = i; $('#file-to-slot').value = String(p.slot); renderFileGrid(); });
    b.addEventListener('dblclick', () => { fileView.pick = i; renderFileGrid(); tryFilePatch(); });
    grid.append(b);
  });
  updateFilePick();
}
function updateFilePick() {
  const p = libFiles[fileView.file]?.patches[fileView.pick];
  $('#file-pick').textContent = p ? `“${p.name}”` : 'Pick a patch in the list (double-click to try it)';
  $('#file-try').disabled = !p;
  $('#file-write').disabled = !p;
}
$('#lib-files').addEventListener('change', async (e) => { await openPatchFiles(e.target.files || []); e.target.value = ''; });
$('#lib-folder').addEventListener('change', async (e) => { await openPatchFiles(e.target.files || []); e.target.value = ''; });
$('#lib-file-sel').addEventListener('change', (e) => { fileView.file = Number(e.target.value); fileView.pick = -1; renderFileGrid(); });

const fileReady = () => {
  if (!midi.output) { warnNotConnected(); return false; }
  if (!midi.sysex) { fileSay('The browser didn\'t allow full MIDI control (SysEx).'); return false; }
  if (bankRx.running || scan.running) return false;
  return true;
};
// Play a patch from a file without storing it: it goes into the synth's current sound.
async function tryFilePatch() {
  const p = libFiles[fileView.file]?.patches[fileView.pick];
  if (!p || !fileReady()) return;
  const into = state.layer === 'lower' ? 'Lower Patch' : 'Upper Patch';
  $('#file-try').disabled = true;
  try {
    const ok = await sendFile(p.msgs, into, fileSay);
    if (!ok) { fileSay(`The synth didn't take “${p.name}” as its current sound: ${lastSendProblem}. You can still write it to a slot.`); return; }
    state.activeName = p.name;
    if (patchMap) applyPatchRaw(p.raw, state.layer);
    lcd(`Try: ${p.name}`, 'Not stored');
    fileSay(`Playing “${p.name}” (not stored — Write keeps it).`);
  } finally { $('#file-try').disabled = false; }
}
$('#file-try').addEventListener('click', tryFilePatch);
$('#file-write').addEventListener('click', async () => {
  const f = libFiles[fileView.file];
  const p = f?.patches[fileView.pick];
  if (!p || !fileReady()) return;
  const toBank = Number($('#file-to-bank').value) || 0;
  const to = Math.max(1, Math.min(128, Number($('#file-to-slot').value) || p.slot));
  const dst = `${bankLetter(toBank)}${pad3(to)}`;
  if (!confirm(`Write “${p.name}” from ${f.title} to ${dst}?\n\nThis replaces “${presetName(toBank, to) || 'the patch there'}” in ${dst}.`)) return;
  $('#file-write').disabled = true;
  try {
    await sendMsgsAndCheck(p.msgs, `“${p.name}”`, toBank, to);
    fileSay($('#read-status').textContent);
  } finally { $('#file-write').disabled = false; renderPatches(); }
});
$('#file-send-all').addEventListener('click', async () => {
  const f = libFiles[fileView.file];
  if (!f || !fileReady()) return;
  const toBank = Number($('#file-to-bank').value) || 0;
  const L = bankLetter(toBank);
  if (!confirm(`Send all ${f.patches.length} patches of “${f.title}” to Bank ${L}?\n\nThis replaces the patches in Bank ${L} on the synth. Receive Bank ${L} first if you want a backup of it.`)) return;
  bankRx.running = true;
  bankRx.stop = false;
  $('#scan-stop').hidden = false;
  $('#file-send-all').disabled = true;
  let sent = 0;
  try {
    for (const p of f.patches) {
      if (bankRx.stop) break;
      const ok = await sendFile(p.msgs, patchFileName(toBank, p.slot), (t) => fileSay(`${sent + 1} of ${f.patches.length} “${p.name}”: ${t}`));
      if (!ok) { fileSay(`Stopped at ${L}${pad3(p.slot)} “${p.name}”: ${lastSendProblem}. ${sent} patch(es) were sent.`); return; }
      storeSlot(toBank, p.slot, p.msgs);
      savePatchName(toBank, p.slot, p.name);
      sent++;
      lcd(`Sending ${L}${pad3(p.slot)}`, p.name, { hold: true });
      if (sent % 16 === 0) renderPatches();
    }
    fileSay(`${bankRx.stop ? 'Stopped: sent' : 'Sent'} ${sent} patch(es) from “${f.title}” to Bank ${L}.`);
  } finally {
    bankRx.running = false;
    $('#scan-stop').hidden = true;
    $('#file-send-all').disabled = false;
    browseBank = toBank;
    renderPatches();
    lcdIdleSoon();
    if (sent && state.positionKnown && (Number(bankInp.value) || 0) === toBank) recall();
  }
});

// Optionally give the patch a new name first (written into the patch data itself).
async function sendPatchAndCheck(bank, from, to, newName = '', toBank = bank) {
  const file = loadSlots(bank)[from];
  if (!file) { setStatus2(`There's no backup of ${bankLetter(bank)}${pad3(from)} yet: receive Bank ${bankLetter(bank)} first.`); return false; }
  return sendMsgsAndCheck(file.map((m) => Uint8Array.from(m)), `${bankLetter(bank)}${pad3(from)}`, toBank, to, newName);
}
// Send one patch transfer to a slot, read the slot back, compare, then play that slot.
async function sendMsgsAndCheck(msgs, srcLabel, toBank, to, newName = '') {
  let sent = decodeFileMessages(msgs);
  if (!sent) { setStatus2('This patch couldn\'t be read, so it wasn\'t sent.'); return false; }
  if (newName.trim()) {
    const renamed = renamePatchFile(msgs, newName);
    if (!renamed) { setStatus2('Couldn\'t write the new name into this patch.'); return false; }
    msgs = renamed.messages.map((m) => Uint8Array.from(m));
    sent = { ...sent, raw: renamed.raw };
  }
  const target = patchFileName(toBank, to);
  const ok = await sendFile(msgs, target, (t) => setStatus2(t));
  if (!ok) return false;
  await sleep(300);
  const back = await receiveStoredPatch(toBank, to); // also files the slot's backup and name
  const src = srcLabel;
  const dst = `${bankLetter(toBank)}${pad3(to)}`;
  if (!back) { setStatus2(`Sent to ${dst}, but the synth didn't send the slot back to check it.`); return false; }
  const match = sameBytes(sent?.raw, back.raw);
  setStatus2(match
    ? `✓ Sent ${src} as “${nameInPatch(sent.raw)}” to ${dst} and read it back: it matches exactly.`
    : `✗ Sent to ${dst}, but what came back differs from what was sent (${sent?.raw?.length} vs ${back.raw.length} bytes${back.name ? `, now named “${back.name}”` : ''}).`);
  log('info', `Send ${src} → ${dst}${newName ? ` renamed “${newName}”` : ''}: ${match ? 'matches' : 'differs'}`);
  if (match) {
    // Writing a slot doesn't change what the synth is playing: select the slot that was just
    // written so the synth loads (and you hear) the new version.
    bankInp.value = String(toBank);
    progInp.value = String(to);
    recall();
    setStatus2(`${$('#read-status').textContent} Now playing ${dst}.`);
  }
  return match;
}
$('#send-one').addEventListener('click', async () => {
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { setStatus2('The browser didn\'t allow full MIDI control (SysEx).'); return; }
  if (bankRx.running || scan.running) return;
  const from = Math.max(1, Math.min(128, Number($('#send-from').value) || 1));
  const to = Math.max(1, Math.min(128, Number($('#send-to').value) || from));
  const toBank = $('#send-to-bank').value === '' ? browseBank : Number($('#send-to-bank').value);
  const src = `${bankLetter(browseBank)}${pad3(from)}`;
  const dst = `${bankLetter(toBank)}${pad3(to)}`;
  const fromName = presetName(browseBank, from) || 'patch';
  const toName = presetName(toBank, to) || 'the patch there';
  const newName = $('#send-name').value.replace(/[^\x20-\x7e]/g, '').slice(0, 16).trim();
  const as = newName ? ` renamed “${newName}”` : '';
  const msg = src === dst
    ? (newName
      ? `Rename ${src} “${fromName}” to “${newName}” on the synth?\n\nOnly the name changes; the sound stays the same.`
      : `Send ${src} “${fromName}” back to its own slot and check it?\n\nIt's the same patch, so nothing changes if this works.`)
    : `Send ${src} “${fromName}”${as} to ${dst}?\n\nThis replaces “${toName}” in ${dst} on the synth.`;
  if (!confirm(msg)) return;
  $('#send-one').disabled = true;
  try {
    const ok = await sendPatchAndCheck(browseBank, from, to, newName, toBank);
    if (ok) $('#send-name').value = '';
  } finally { $('#send-one').disabled = false; renderPatches(); }
});
$('#bank-receive').addEventListener('click', () => receiveBanks([0, 1, 2, 3]));

$('#dump-export').addEventListener('click', () => {
  const msgs = loadDump(browseBank);
  if (!msgs.length) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(toSyxBlob(msgs));
  a.download = `ubxa-d-bank-${bankLetter(browseBank)}.syx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// Wait for the synth's answer to a packet: resolves 'ok', 'cancel' or 'timeout'.
// While sending, everything the synth sends back is recorded so a refusal can be explained.
const sendTrace = { on: false, lines: [] };
const endStyle = load('ubxad.endstyle', {}); // { offset, dev, example } learned from the synth's own transfers
let lastSendProblem = '';
const hexOf = (b) => Array.from(b).slice(0, 24).map((x) => x.toString(16).padStart(2, '0')).join(' ') + (b.length > 24 ? ` … (${b.length} bytes)` : '');
// Wait for the synth's answer to a packet. Learned from the synth on 8 Dec:
//   F0 7E dev 7F nn F7  received (as a receiver it answers 00 every time, not the packet number)
//   F0 7E dev 7E nn F7  checksum wrong — send that packet again
//   F0 7E dev 7D nn F7  cancelled
// Resolves 'ok', 'nak' (send again), 'cancel' or 'timeout'.
function waitAnswer(packet, timeout = 3000) { // eslint-disable-line no-unused-vars
  return new Promise((resolve) => {
    const t = setTimeout(() => { hsWaiter = null; resolve('timeout'); }, timeout);
    hsWaiter = (b) => {
      const kind = b[3] === 0x7f ? 'ok' : b[3] === 0x7e ? 'nak' : b[3] === 0x7d ? 'cancel' : null;
      if (!kind) return;
      clearTimeout(t);
      hsWaiter = null;
      resolve(kind);
    };
  });
}
// Send a bank backup: each stored patch goes back as its own "PatchX" file, aimed at the
// same slot in the chosen bank. (Older single-file backups go as one "Bank X" file.)
async function sendBank(msgs, bank) {
  const files = splitFiles(msgs);
  const patchFiles = files.filter((f) => PATCHX.test(headerFileName(Array.from(f[0]))));
  if (!patchFiles.length) return sendFile(msgs, `Bank ${bankLetter(bank)}`);
  bankRx.running = true;
  bankRx.stop = false;
  $('#scan-stop').hidden = false;
  let sent = 0;
  try {
    for (const f of patchFiles) {
      if (bankRx.stop) break;
      const slot = Number(PATCHX.exec(headerFileName(Array.from(f[0])))[2]) + 1;
      const target = patchFileName(bank, slot);
      const ok = await sendFile(f, target, (t) => setStatus2(`Sending ${sent + 1} of ${patchFiles.length}: ${t}`));
      if (!ok) { setStatus2(`Stopped at ${target}: ${lastSendProblem || 'the synth didn\'t accept it'}. ${sent} patch(es) were sent.`); return false; }
      sent++;
      lcd(`Sending ${target.slice(7)}`, `${sent}/${patchFiles.length}`, { hold: true });
    }
  } finally {
    bankRx.running = false;
    $('#scan-stop').hidden = true;
    lcdIdleSoon();
  }
  setStatus2(`Sent ${sent} patch(es) to Bank ${bankLetter(bank)} on the synth.`);
  // reload the patch that's selected so the synth plays its stored (possibly new) version
  if (state.positionKnown) recall();
  return true;
}
// Send a saved transfer to the synth as `target` ("Bank B", "Upper Patch"), packet by packet,
// waiting for the synth's answer after each.
// The ways of writing the packets the editor tries, in order, until the synth accepts one:
//   dev   the device byte in each message: as the synth sent it, the synth's id, or "all"
//   first the number of the first data packet
//   ck    which byte the packet checksum starts from (the synth's own packets start at 11,
//         the packet number; tests on 8 Dec showed packet 0 accepted and packet 1 rejected,
//         which fits a receiver that leaves the packet number out, i.e. starts at 12)
// Earlier tests ruled out starting the numbering at 1 (cancelled) and the device byte.
// Tests on 8 Dec: the checksum from byte 11 (as the synth itself writes it) is right — other
// ranges got the synth's "checksum wrong" reply — so that comes first; the rest are fallbacks.
const SEND_VARIANTS = [
  { dev: 'orig', first: 0, ck: 11 },
  { dev: 'synth', first: 0, ck: 11 },
  { dev: 'orig', first: 0, ck: 12 },
];
const sendVariant = { index: load('ubxad.sendvariant.v3', -1) }; // remembered once one works

function buildSend(msgs, target, v) {
  const named = retarget(msgs, target); // file name (and "all" in the header's sender byte)
  const original = msgs.map((m) => Array.from(m));
  const devFor = (i) => (v.dev === 'orig' ? original[i][7] : v.dev === 'synth' ? (endStyle.dev ?? 0) : 0x7f);
  const out = named.map((b, i) => { const c = b.slice(); c[7] = devFor(i); return c; });
  const header = out.find((b) => isFileHeader(b));
  const packets = out.filter((b) => isFilePacket(b)).map((b, i) => {
    const c = b.slice();
    c[11] = (i + v.first) & 0x7f;
    let x = 0;
    for (let k = v.ck ?? 11; k < c.length - 2; k++) x ^= c[k];
    c[c.length - 2] = x & 0x7f; // checksum over the (renumbered) packet
    return c;
  });
  return { header, packets };
}

async function sendFile(msgs, target, say = setStatus2) {
  const setStatus2 = say; // eslint-disable-line no-shadow
  const order = sendVariant.index >= 0
    ? [sendVariant.index, ...SEND_VARIANTS.map((_, i) => i).filter((i) => i !== sendVariant.index)]
    : SEND_VARIANTS.map((_, i) => i);
  const problems = [];
  for (const vi of order) {
    const res = await sendFileOnce(msgs, target, SEND_VARIANTS[vi], setStatus2);
    if (res === true) {
      if (sendVariant.index !== vi) {
        sendVariant.index = vi;
        save('ubxad.sendvariant.v3', vi);
        log('info', `The synth accepts packets written as variant ${vi + 1} (${JSON.stringify(SEND_VARIANTS[vi])}); remembered.`);
      }
      return true;
    }
    problems.push(`try ${problems.length + 1}: ${lastSendProblem}`);
    if (res === 'format') break;
    // only try another way if the synth rejected the data; give it a moment after cancelling
    await sleep(700);
  }
  lastSendProblem = problems.join(' ‖ ');
  setStatus2(`${target} wasn't accepted. ${lastSendProblem}`);
  return false;
}

// One attempt with one way of writing the packets: true, false, or 'format'.
async function sendFileOnce(msgs, target, v, setStatus2) {
  const { header, packets } = buildSend(msgs, target, v);
  if (!header || !packets.length) {
    lastSendProblem = 'this backup isn\'t in the synth\'s transfer format';
    return 'format';
  }
  lastSendProblem = '';
  sendTrace.on = true;
  sendTrace.lines = [];
  const tx = (b) => { sendTrace.lines.push(`TX ${hexOf(b)}`); sendQuiet(b); };
  const dev = endStyle.dev ?? 0x7f;
  const fail = (step) => {
    sendTrace.on = false;
    const heard = sendTrace.lines.filter((l) => l.startsWith('RX')).slice(-3);
    lastSendProblem = `${step}${heard.length ? ` (synth: ${heard.map((l) => l.slice(3)).join(' | ')})` : ' (no reply)'}`;
    sendTrace.lines.forEach((l) => log('info', `Send ${target} ${l}`));
    return false;
  };
  try {
    setStatus2(`Sending ${target}…`);
    tx(header);
    let a = await waitAnswer(0, 4000);
    if (a !== 'ok') return fail(a === 'cancel' ? 'cancelled at the start' : 'no answer to the start');
    for (let i = 0; i < packets.length; i++) {
      // send; if the synth says the checksum was wrong, send the same packet again (up to 3 times)
      let tries = 0;
      do {
        tx(packets[i]);
        a = await waitAnswer(packets[i][11]);
      } while (a === 'nak' && ++tries < 3);
      if (a !== 'ok') {
        if (a !== 'cancel') tx([0xf0, 0x7e, dev, 0x7d, packets[i][11], 0xf7]);
        return fail(`data packet ${i + 1} of ${packets.length} ${a === 'nak' ? 'had a checksum the synth kept refusing' : a === 'cancel' ? 'was cancelled by the synth' : 'got no answer'}`);
      }
      if (i % 4 === 0) setStatus2(`Sending ${target}: packet ${i + 1} of ${packets.length}…`);
    }
    // End the transfer the way the synth ends its own (number and device id learned when receiving).
    const endN = (packets.length + v.first + (endStyle.offset ?? 0)) & 0x7f;
    tx([0xf0, 0x7e, dev, 0x7b, endN, 0xf7]);
    a = await waitAnswer(endN, 5000);
    if (a !== 'ok') return fail(`all ${packets.length} data packets taken, but the end wasn't confirmed`);
    // a confirmation with a different number still means the synth closed the transfer
    setStatus2(`Sent ${target} to the synth (${packets.length} packets).`);
    log('out', `Sent ${target} (${packets.length} packets)`);
    return true;
  } finally {
    sendTrace.on = false;
  }
}
$('#dump-send').addEventListener('click', async () => {
  const msgs = loadDump(browseBank);
  if (!msgs.length) return;
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { setStatus2('The browser didn\'t allow full MIDI control (SysEx), so nothing can be sent.'); return; }
  const target = `Bank ${bankLetter(browseBank)}`;
  if (!confirm(`Send this bank to the synth as ${target}?\n\nIt replaces all 128 patches in ${target} on the synth. Save a backup of that bank first if you might want it back.`)) return;
  $('#dump-send').disabled = true;
  try { await sendBank(msgs, browseBank); } finally { $('#dump-send').disabled = false; }
});

$('#dump-import').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const msgs = messagesFromSyx(new Uint8Array(await f.arrayBuffer()));
  e.target.value = '';
  if (!msgs.length) { setStatus2('That file has no SysEx data in it.'); return; }
  // A file of stored patches ("PatchX A001" …): file each one into its bank slot.
  const files = splitFiles(msgs);
  let opened = 0;
  let lastBank = browseBank;
  for (const fm of files) {
    const d = decodeFileMessages(fm);
    const px = d && PATCHX.exec(d.fileName);
    if (!px) continue;
    lastBank = 'ABCD'.indexOf(px[1]);
    storeSlot(lastBank, Number(px[2]) + 1, fm);
    const nm = nameInPatch(d.raw);
    if (nm) savePatchName(lastBank, Number(px[2]) + 1, nm);
    opened++;
  }
  if (opened) {
    browseBank = lastBank;
    setStatus2(`Opened ${f.name}: ${opened} stored patch(es) with their names.`);
    renderPatches();
    return;
  }
  const decoded = decodeFileMessages(msgs);
  const m = decoded && /^Bank ([A-D])/.exec(decoded.fileName);
  const bank = m ? 'ABCD'.indexOf(m[1]) : browseBank;
  storeDump(bank, msgs);
  const names = decoded ? namesInBank(decoded.raw) : (namesFromDump(msgs).names || null);
  if (names) saveBankNames(bank, names);
  browseBank = bank;
  setStatus2(`Opened ${f.name}${decoded ? ` (“${decoded.fileName}”, ${decoded.raw.length.toLocaleString()} bytes)` : ''} as the Bank ${bankLetter(bank)} backup${names ? ` with ${names.filter(Boolean).length} names` : ''}.`);
  renderPatches();
});

document.querySelectorAll('.move-bank').forEach((b) => b.addEventListener('click', () => {
  if (!lastDump) return;
  const to = Number(b.dataset.bank);
  if (to === browseBank) return;
  saveBankNames(browseBank, new Array(128).fill(''));
  saveBankNames(to, lastDump.names);
  storeDump(to, lastDump.msgs);
  browseBank = to;
  $('#read-status').textContent = `Moved the names to Bank ${'ABCD'[to]}.`;
  renderPatches();
}));

setInterval(() => { if ($('#dlg-patches').open) renderReadDiag(); }, 1000);

/* ---------------- active patch name over SysEx (as the person's Autosampler app does) ---------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nameReader = new DumpReader();
const nameRead = { active: false, resolve: null, timer: 0 };
let lastNameError = '';
function sendQuiet(bytes) {
  midi._mute = true;
  midi.send(bytes);
  midi._mute = false;
}
function finishNameRead(name, err) {
  clearTimeout(nameRead.timer);
  nameRead.active = false;
  const r = nameRead.resolve;
  nameRead.resolve = null;
  lastNameError = err || '';
  r?.(name || '');
}
function feedNameReader(bytes) {
  const reply = nameReader.feed(bytes);
  if (reply) sendQuiet(reply);
  if (nameReader.complete) finishNameRead(nameReader.name, nameReader.error);
}
// Ask the synth for the active patch and resolve with its name ('' if none came back).
// Reads never overlap: a second read waits for the first, and a read that times out
// cancels the synth's transfer and pauses, so two transfers can't get mixed together.
let nameQueue = Promise.resolve();
function readActiveName(opts = {}) {
  const run = nameQueue.then(() => doReadActiveName(opts));
  nameQueue = run.catch(() => '');
  return run;
}
function doReadActiveName({ lower = false, timeout = 4000 } = {}) {
  if (!midi.output || !midi.sysex) return Promise.resolve('');
  nameReader.reset(lower ? 'Lower Patch' : 'Upper Patch');
  return new Promise((resolve) => {
    nameRead.active = true;
    nameRead.resolve = resolve;
    nameRead.timer = setTimeout(() => {
      sendQuiet([0xf0, 0x7e, nameReader.sender & 0x7f, 0x7d, nameReader.packets & 0x7f, 0xf7]); // cancel
      finishNameRead('', 'No reply from the synth (check SysEx is allowed and the synth is on)');
    }, timeout);
    sendQuiet(patchRequest({ lower }));
    log('out', `Asked the synth for the ${lower ? 'lower' : 'current'} patch name`);
  }).then(async (name) => {
    if (lastNameError) await sleep(300); // let a cancelled transfer die down
    return name;
  });
}

// Names are short words; a read that comes back full of symbols is treated as damaged.
function looksLikeName(name) {
  const s = name.replace(/\s+/g, '');
  if (!s) return false;
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  const odd = (s.match(/[^A-Za-z0-9\-'’/.&+()!?,:#]/g) || []).length;
  return odd === 0 && letters / s.length >= 0.4;
}
// Read, and if the result looks damaged, read again: keep it only if both reads agree
// or the second one looks right.
async function readNameCarefully(opts = {}) {
  const first = await readActiveName(opts);
  if (!first || looksLikeName(first)) return first;
  await sleep(200);
  const second = await readActiveName(opts);
  if (second && (second === first || looksLikeName(second))) return second;
  log('info', `Ignored a damaged-looking patch name (“${first}”${second ? ` / “${second}”` : ''}).`);
  return '';
}
let nameTimerId = 0;
function scheduleNameRead(delay = 350, { force = false } = {}) {
  clearTimeout(nameTimerId);
  // A saved name is used as is; the synth is only asked for patches the editor doesn't know
  // yet, or when you choose to read again.
  const savedBank = Number($('#inp-bank').value) || 0;
  const savedProg = Number($('#inp-prog').value) || 1;
  // Once the patch layout is learned, every patch change is read anyway (one quick
  // transfer) so the knobs can follow it; otherwise a saved name is enough.
  // A saved name shows at once; the synth is still asked (one quick read) to confirm it
  // really loaded that patch, which also catches a bank change it didn't follow.
  if (!force && state.positionKnown && presetName(savedBank, savedProg)) lcd(presetLine(), 'Saved name');
  nameTimerId = setTimeout(async () => {
    const bank = Number($('#inp-bank').value) || 0;
    const prog = Number($('#inp-prog').value) || 1;
    const known = state.positionKnown;
    let name = await readNameCarefully();
    if (!name) {
      if (lastNameError && lastNameError !== 'replaced by a newer read') log('info', `Couldn't read the patch name: ${lastNameError}`);
      return;
    }
    const expected = known ? presetName(bank, prog) : '';
    if (expected && name !== expected && !force) {
      // The synth is playing something else than the slot asked for: most likely it didn't
      // take the bank change. Try the other ways of sending the bank, keep the one that works.
      const styles = ['lsb', 'msb', 'both'].filter((s) => s !== state.bankStyle);
      let fixed = false;
      for (const s of styles) {
        midi.channel = state.channels[state.layer];
        midi.program(bank, prog - 1, s);
        await sleep(450);
        const again = await readNameCarefully();
        if (again === expected) {
          log('info', `The synth changes bank when it's sent as “${s}” (was “${state.bankStyle}”); using that from now on.`);
          state.bankStyle = s;
          save('ubxad.bankstyle2', s);
          name = again;
          fixed = true;
          break;
        }
      }
      if (!fixed) {
        log('info', `Asked for ${bankLetter(bank)}${pad3(prog)} “${expected}”, but the synth is playing “${name}”. The saved name wasn't changed.`);
        lcd(`Playing: ${name}`, `Not ${bankLetter(bank)}${pad3(prog)}?`);
        state.activeName = name;
        return; // don't file the wrong name under this slot
      }
    }
    state.activeName = name;
    if (known) savePatchName(bank, prog, name);
    log('in', `Patch name: ${name}`);
    const applied = patchMap && nameReader.raw && !learn.running ? applyPatchRaw(nameReader.raw) : 0;
    lcd(presetLine(), applied ? 'Knobs from synth' : 'Name from synth');
    if ($('#dlg-patches').open) renderPatches();
  }, delay);
}
$('#read-now').addEventListener('click', () => scheduleNameRead(0, { force: true }));

/* ---------------- knobs follow loaded patches (learned patch layout) ---------------- */
const LS_PATCHMAP = 'ubxad.patchmap.v1';
let patchMap = load(LS_PATCHMAP, null); // { entries, size, learnedAt }
const learn = { running: false, stop: false };

function applyPatchRaw(raw, layerName = 'upper') {
  if (!patchMap?.entries?.length || !raw) return 0;
  let n = 0;
  for (const e of patchMap.entries) {
    for (const [id, v] of valuesFromEntry(e, raw, { combos: COMBOS, byId, optionToValue, valueToOption })) {
      if (!byId[id]) continue;
      if (layerName === state.layer) setValue(id, v, { send: false, record: false, show: false });
      else state.layers[layerName][id] = v;
      n++;
    }
  }
  save(LS_CUR, state.layers);
  document.body.classList.remove('stale');
  return n;
}

function renderLearnStatus() {
  const el = $('#learn-status');
  if (!el) return;
  el.textContent = patchMap?.entries?.length
    ? `Knobs follow loaded patches: ${patchMap.entries.length} settings learned (${new Date(patchMap.learnedAt).toLocaleDateString()}).`
    : 'Not learned yet: after loading a patch the knobs keep showing your last edits.';
  $('#learn-forget').hidden = !patchMap;
}

// Settings that live outside the patch (performance, global, whole-synth) are left out:
// changing them here couldn't be undone by reloading the patch.
const LEARN_SKIP_SECTIONS = new Set(['Manual', 'Perf LFO', 'Vintage']);
const LEARN_SKIP_IDS = new Set(['unisonPriority', 'portaExp', 'portaQuant', 'bendOsc2']);

$('#learn-layout').addEventListener('click', async () => {
  if (learn.running || scan.running) return;
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { setStatus2('The browser didn\'t allow full MIDI control (SysEx), so the layout can\'t be learned.'); return; }
  if (!state.positionKnown) { setStatus2('Load a patch first (Preset − / +) so the editor can put it back afterwards.'); return; }
  if (!confirm('Learn the patch layout?\n\nThe editor changes each setting of the current patch a little and reads it back (1–3 minutes), then reloads the stored patch so nothing is kept. Don\'t touch the synth meanwhile.')) return;

  learn.running = true;
  learn.stop = false;
  $('#learn-layout').disabled = true;
  $('#learn-stop').hidden = false;
  const readRaw = async () => {
    await readActiveName({ timeout: 3000 });
    return nameReader.raw && !nameReader.error.startsWith('Unsupported') ? nameReader.raw.slice() : null;
  };
  const say = (t) => { $('#learn-status').textContent = t; };
  try {
    enableSynthMidi();
    midi.channel = state.channels.upper;
    const b1 = await readRaw();
    await sleep(120);
    const b2 = await readRaw();
    if (!b1 || !b2) { say('The synth didn\'t send the patch back, so nothing was learned.'); return; }
    const ignore = new Set(diffIndices(b1, b2)); // bytes that change on their own
    const entries = [];
    const doneCombos = new Set();
    const list = ALL_CONTROLS.filter((c) => !LEARN_SKIP_SECTIONS.has(c.section) && !LEARN_SKIP_IDS.has(c.id));
    for (let i = 0; i < list.length && !learn.stop; i++) {
      const c = list[i];
      say(`Learning ${i + 1} of ${list.length}: ${c.section} › ${c.label}`);
      lcd('Learning layout', `${i + 1}/${list.length} ${c.label}`, { hold: true });
      if (c.msg.kind === 'nrpn' && c.msg.enc === 'combo') {
        const key = nrpnKey(c);
        if (doneCombos.has(key)) continue;
        doneCombos.add(key);
        midi.nrpn(c.msg.n[0], c.msg.n[1], 0);
        await sleep(90);
        const r1 = await readRaw();
        midi.nrpn(c.msg.n[0], c.msg.n[1], 1);
        await sleep(90);
        const r2 = await readRaw();
        const e = r1 && r2 ? deriveCombo(key, r1, r2, ignore) : null;
        if (e) entries.push(e);
        continue;
      }
      let x1, x2;
      if (c.type === 'switch') { x1 = 0; x2 = 127; }
      else if (c.type === 'select') {
        const n = c.options.length;
        x1 = optionToValue(n > 2 ? 1 : 0, n);
        x2 = optionToValue(n > 2 ? 2 : 1, n);
      } else { x1 = c.steps ? snap(32, c.steps) : 20; x2 = c.steps ? snap(96, c.steps) : 100; }
      setValue(c.id, x1, { record: false, show: false });
      await sleep(90);
      const r1 = await readRaw();
      setValue(c.id, x2, { record: false, show: false });
      await sleep(90);
      const r2 = await readRaw();
      const e = r1 && r2 ? deriveEntry(c, x1, r1, x2, r2, ignore) : null;
      if (e) entries.push(e);
    }
    if (entries.length) {
      patchMap = { entries, size: b1.length, learnedAt: Date.now() };
      save(LS_PATCHMAP, patchMap);
      log('info', `Learned where ${entries.length} settings sit in a patch.`);
    }
    say(`${learn.stop ? 'Stopped' : 'Done'}: learned ${entries.length} settings. Reloading your patch…`);
  } finally {
    learn.running = false;
    $('#learn-layout').disabled = false;
    $('#learn-stop').hidden = true;
    recall(); // reload the stored patch: undoes every test change, then reads it into the knobs
    setTimeout(renderLearnStatus, 2500);
  }
});
$('#learn-stop').addEventListener('click', () => { learn.stop = true; });
$('#learn-forget').addEventListener('click', () => {
  if (!confirm('Forget the learned patch layout?')) return;
  patchMap = null;
  localStorage.removeItem(LS_PATCHMAP);
  renderLearnStatus();
});
renderLearnStatus();
$('#names-export').addEventListener('click', () => download('ubxa-d-patch-names.json', exportNames()));
readJson($('#names-import'), (data) => {
  const n = importNames(data);
  $('#read-status').textContent = n ? `Loaded ${n} saved patch names.` : 'That file has no patch names in it.';
  renderPatches();
  lcdIdle();
});

// Read every name in a bank by stepping through it, then go back.
const scan = { running: false, stop: false };
$('#scan-bank').addEventListener('click', async () => {
  if (scan.running || bankRx.running) return;
  if (!midi.output) { warnNotConnected(); return; }
  if (!midi.sysex) { $('#read-status').textContent = 'The browser didn\'t allow full MIDI control (SysEx), so names can\'t be read.'; return; }
  const bank = browseBank;
  // Best way: ask for each stored patch ("PatchX A001" …) — names and a full backup,
  // without changing the patch the synth is playing.
  $('#scan-bank').disabled = true;
  const whole = await receiveBank(bank);
  $('#scan-bank').disabled = false;
  if (whole) {
    setStatus2(`Read ${whole.named} names from Bank ${'ABCD'[bank]} (${whole.got} patches, also kept as a backup).`);
    renderPatches();
    return;
  }
  const back = { bank: Number(bankInp.value) || 0, prog: Number(progInp.value) || 1, known: state.positionKnown };
  scan.running = true;
  scan.stop = false;
  $('#scan-stop').hidden = false;
  $('#scan-bank').disabled = true;
  enableSynthMidi();
  await sleep(150);
  midi.channel = state.channels.upper;
  let got = 0;
  for (let p = 1; p <= 128 && !scan.stop; p++) {
    midi.program(bank, p - 1, state.bankStyle);
    await sleep(450);
    let name = await readNameCarefully({ timeout: 2500 });
    if (!name && !scan.stop) { await sleep(300); name = await readNameCarefully({ timeout: 2500 }); } // one retry
    if (name) { savePatchName(bank, p, name); got++; }
    $('#read-status').textContent = `Reading Bank ${'ABCD'[bank]}: patch ${p} of 128${name ? ` — ${name}` : ''}`;
    lcd(`Reading ${'ABCD'[bank]}${String(p).padStart(3, '0')}`, name || '…', { hold: true });
    if (p % 8 === 0 && $('#dlg-patches').open) renderPatches();
  }
  scan.running = false;
  $('#scan-stop').hidden = true;
  $('#scan-bank').disabled = false;
  $('#read-status').textContent = `${scan.stop ? 'Stopped' : 'Done'}: read ${got} name(s) in Bank ${'ABCD'[bank]}. Going back to your patch.`;
  // back to where the synth was
  bankInp.value = String(back.bank);
  progInp.value = String(back.prog);
  state.positionKnown = back.known;
  recall();
  renderPatches();
});
$('#scan-stop').addEventListener('click', () => { scan.stop = true; bankRx.stop = true; });

/* ---------------- fit the whole panel on one screen ---------------- */
const stage = $('#stage');
function fitStage() {
  const desktop = window.innerWidth >= 900;
  document.body.classList.toggle('fit', desktop);
  if (!desktop) { stage.style.transform = ''; stage.style.marginLeft = ''; stage.style.marginTop = ''; return; }
  const w = stage.offsetWidth;
  const h = stage.offsetHeight;
  const sc = Math.min(window.innerWidth / w, window.innerHeight / h, 1.25);
  stage.style.transform = `scale(${sc})`;
  stage.style.marginLeft = `${Math.max(0, (window.innerWidth - w * sc) / 2)}px`;
  stage.style.marginTop = `${Math.max(0, (window.innerHeight - h * sc) / 2)}px`;
}
window.addEventListener('resize', fitStage);
new ResizeObserver(fitStage).observe(stage);

/* ---------------- start ---------------- */
renderPanel();
renderKeys();
fitStage();
updateUndoButtons();
updateShift();
updateStatus();
log('info', Midi.supported()
  ? 'Looking for the UB-Xa D on USB… (allow MIDI access if the browser asks)'
  : 'Open this page in Chrome or Edge to talk to the synth over USB.');
// Connect straight away: the synth is on USB, so there's nothing to set up first.
if (Midi.supported()) connectMidi({ quiet: true });
