// Reading the active patch (and its name) from the UB-Xa D over SysEx.
// Follows the protocol used by the person's own Hardware Autosampler (Ubxa.cpp):
//
//   request  F0 00 20 32 00 01 <model 3A> <device 7F> 74 07 03 7F 'BIN ' "Upper Patch     " F7
//   synth -> header  (…74 07 01 …, "BIN ", size as 4×7 bits, file name)      editor ACKs packet 0
//   synth -> packets (…74 07 02 <n> <len> <7-bit packed data> <xor> F7)     editor ACKs each <n>
//   synth -> F0 7E <dev> 7B <n> F7  (end)                                     editor ACKs, done
//   ACK = F0 7E <dev> 7F <n> F7, cancel = F0 7E <dev> 7D <n> F7
//
// The decoded patch keeps its 16-letter name in bytes 78-93, two letters per byte pair.

export const MODEL_DESKTOP = 0x3a;
export const DEVICE_ALL = 0x7f;

const handshake = (device, type, packet) => [0xf0, 0x7e, device & 0x7f, type, packet & 0x7f, 0xf7];

export function patchRequest({ model = MODEL_DESKTOP, device = DEVICE_ALL, lower = false } = {}) {
  const file = (lower ? 'Lower Patch' : 'Upper Patch').padEnd(16, ' ');
  return [0xf0, 0x00, 0x20, 0x32, 0x00, 0x01, model, device, 0x74, 0x07, 0x03, 0x7f,
    ...'BIN '.split('').map((c) => c.charCodeAt(0)),
    ...file.split('').map((c) => c.charCodeAt(0)), 0xf7];
}

const text = (b, from, len) => String.fromCharCode(...b.slice(from, from + len)).trim();

/* ---------- whole files (banks) over the same transfer protocol ---------- */

// Ask the synth to send a file by name: "Upper Patch", "Lower Patch", "Bank A" … "Bank D".
// (Patch names are confirmed by the person's own app; bank names follow the synth's
// Sysex Data Dump menu.)
export function fileRequest(fileName, { model = MODEL_DESKTOP, device = DEVICE_ALL } = {}) {
  const file = fileName.padEnd(16, ' ').slice(0, 16);
  return [0xf0, 0x00, 0x20, 0x32, 0x00, 0x01, model, device, 0x74, 0x07, 0x03, 0x7f,
    ...'BIN '.split('').map((c) => c.charCodeAt(0)),
    ...file.split('').map((c) => c.charCodeAt(0)), 0xf7];
}

const PREFIX = [0xf0, 0x00, 0x20, 0x32, 0x00, 0x01];
// Model numbers in the transfer: 3A = UB-Xa D desktop, 21 = UB-Xa keyboard (same patch format;
// patch files made for the keyboard carry 21). `model` null accepts either.
export const MODEL_KEYBOARD = 0x21;
const MODELS = [MODEL_DESKTOP, MODEL_KEYBOARD];
const isTransfer = (b, model) => b.length >= 12 && PREFIX.every((v, i) => b[i] === v) && (model == null ? MODELS.includes(b[6]) : b[6] === model) && b[8] === 0x74 && b[9] === 0x07;
export const isFileHeader = (b, model = null) => isTransfer(b, model) && b[10] === 1;
export const isFilePacket = (b, model = null) => isTransfer(b, model) && b[10] === 2;
export const isHandshake = (b) => b.length === 6 && b[0] === 0xf0 && b[1] === 0x7e && b[5] === 0xf7;
// The file name sits at byte 20, or at byte 23 in the 40-byte header form (the person's
// app checks both). Known names are preferred when both look like text.
const KNOWN_FILE = /^(Upper Patch|Lower Patch|Bank [A-D]|Current Program|Globals|Split Double)/;
export function headerNameSpots(b) {
  const spots = [{ at: 20, name: text(b, 20, 16) }];
  if (b.length === 40) spots.push({ at: 23, name: text(b, 23, 16) });
  return spots;
}
export function headerFileName(b, accept = () => true) {
  const spots = headerNameSpots(b).filter((s) => accept(s.name));
  return (spots.find((s) => KNOWN_FILE.test(s.name)) || spots[0] || { name: '' }).name;
}

// 7-bit packed -> bytes (one byte of high bits, then 7 data bytes).
function unpack(encoded) {
  const raw = [];
  for (let i = 0; i < encoded.length; i += 8) {
    for (let bit = 0; bit < 7 && i + 1 + bit < encoded.length; bit++) raw.push(encoded[i + 1 + bit] | (((encoded[i] >> bit) & 1) << 7));
  }
  return raw;
}

// Receives any file the synth sends (asked for, or started from its own menu), replying
// to every packet so the transfer keeps going. Keeps the messages for a .syx backup.
export class FileReceiver {
  constructor() { this.reset(); }

  reset({ accept = () => true, model = null, device = DEVICE_ALL, maxSize = 1 << 20 } = {}) {
    this.accept = accept;
    this.model = model;
    this.device = this.sender = device;
    this.maxSize = maxSize;
    this.fileName = '';
    this.declaredSize = 0;
    this.packets = 0;
    this.encoded = [];
    this.messages = [];
    this.lastPacket = null;
    this.raw = null;
    this.error = '';
    this.header = false;
    this.complete = false;
  }

  fail(msg) {
    this.error = msg;
    this.complete = true;
    return handshake(this.sender, 0x7d, this.packets);
  }

  feed(bytes) {
    const b = Array.from(bytes);
    const n = b.length;
    if (this.complete || n < 6 || b[0] !== 0xf0 || b[n - 1] !== 0xf7) return null;
    if (isHandshake(b)) {
      if (!this.header) return null;
      if (b[3] === 0x7d) return this.fail('The synth cancelled the transfer.');
      if (b[3] !== 0x7b) return null;
      this.endBytes = b.slice(); // how the synth ends its own transfers (copied when sending)
      const raw = unpack(this.encoded);
      if (raw.length < this.declaredSize) return this.fail(`Incomplete file (${raw.length} of ${this.declaredSize} bytes).`);
      this.raw = raw.slice(0, this.declaredSize);
      this.complete = true;
      return handshake(this.sender, 0x7f, b[4]);
    }
    if (!isTransfer(b, this.model)) return null;
    for (let i = 1; i < n - 1; i++) if (b[i] > 127) return this.fail('Invalid MIDI data byte.');
    if (b[10] === 1) {
      if (n !== 37 && n !== 40) return this.fail('Unsupported file header length.');
      const name = headerFileName(b, this.accept);
      if (!name) return null;
      if (String.fromCharCode(...b.slice(12, 16)) !== 'BIN ') return this.fail('Unsupported file type.');
      let size = 0;
      for (let i = 0; i < 4; i++) size |= b[16 + i] << (i * 7);
      if (size < 1 || size > this.maxSize) return this.fail('Invalid file size.');
      this.fileName = name;
      this.declaredSize = size;
      this.sender = b[11] === 127 ? this.device : b[11];
      this.encoded = [];
      this.messages = [Uint8Array.from(b)];
      this.lastPacket = null;
      this.packets = 0;
      this.header = true;
      return handshake(this.sender, 0x7f, 0);
    }
    if (b[10] !== 2 || !this.header) return null;
    if (n < 16 || n !== b[12] + 16) return this.fail('Truncated data packet.');
    let checksum = 0;
    for (let i = 11; i < n - 2; i++) checksum ^= b[i];
    if ((checksum & 127) !== b[n - 2]) return this.fail('Data checksum mismatch.');
    const key = b.join(',');
    if (this.packets > 0 && b[11] === ((this.packets - 1) & 127) && key === this.lastPacket) return handshake(this.sender, 0x7f, b[11]);
    if (b[11] !== (this.packets & 127)) return this.fail('Missing or out-of-order packet.');
    const maxEncoded = Math.floor((this.declaredSize + 6) / 7) * 8;
    if (this.encoded.length + b[12] + 1 > maxEncoded) return this.fail('Transfer exceeds its declared size.');
    this.encoded.push(...b.slice(13, n - 2));
    this.messages.push(Uint8Array.from(b));
    this.lastPacket = key;
    this.packets++;
    return handshake(this.sender, 0x7f, b[11]);
  }
}

// Decode a saved .syx (header + packets in this protocol) without the synth.
export function decodeFileMessages(messages, model = null) {
  const r = new FileReceiver();
  r.reset({ model });
  for (const m of messages) r.feed(m);
  if (!r.header) return null;
  r.feed([0xf0, 0x7e, 0x7f, 0x7b, r.packets & 0x7f, 0xf7]);
  return r.raw ? { fileName: r.fileName, raw: r.raw, messages: r.messages } : null;
}

// The 16-letter name stored at byte 78 of a patch (two letters per byte pair).
export function nameInPatch(raw, start = 0) {
  let name = '';
  for (let i = start + 78; i < start + 94; i += 2) {
    if (i + 1 >= raw.length) return '';
    const first = (raw[i] >> 7) | (raw[i + 1] << 1);
    const second = raw[i] & 127;
    if (first < 32 || first > 126 || second < 32 || second > 126) return '';
    name += String.fromCharCode(first, second);
  }
  return name.trim();
}

// Write a new name into a saved patch transfer: change the 16 name letters in the patch
// data, pack it again and refresh each packet's checksum (from byte 11, as the synth writes
// it). Returns { messages, raw } or null.
export function renamePatchFile(messages, newName) {
  const d = decodeFileMessages(messages);
  if (!d || d.raw.length < 94) return null;
  const raw = d.raw.slice();
  const name = newName.replace(/[^\x20-\x7e]/g, '').slice(0, 16).padEnd(16, ' ');
  for (let k = 0; k < 8; k++) {
    const c1 = name.charCodeAt(2 * k);
    const c2 = name.charCodeAt(2 * k + 1);
    raw[78 + 2 * k] = c2 | ((c1 & 1) << 7);
    raw[79 + 2 * k] = c1 >> 1;
  }
  const enc = [];
  for (let i = 0; i < raw.length; i += 7) {
    const g = raw.slice(i, i + 7);
    let hi = 0;
    g.forEach((x, j) => { hi |= ((x >> 7) & 1) << j; });
    enc.push(hi, ...g.map((x) => x & 127));
  }
  let pos = 0;
  const out = messages.map((m) => {
    const b = Array.from(m);
    if (!isFilePacket(b)) return b;
    const len = b.length - 15; // data runs from byte 13 to the checksum
    for (let k = 0; k < len; k++) if (pos + k < enc.length) b[13 + k] = enc[pos + k];
    pos += len;
    let x = 0;
    for (let k = 11; k < b.length - 2; k++) x ^= b[k];
    b[b.length - 2] = x & 127;
    return b;
  });
  return { messages: out, raw };
}

// A bank = 128 patches back to back; read each patch's name.
export function namesInBank(raw, count = 128) {
  if (!raw || raw.length < count * 94) return null;
  const size = raw.length / count;
  if (!Number.isInteger(size)) return null;
  const names = Array.from({ length: count }, (_, i) => nameInPatch(raw, i * size));
  return names.filter(Boolean).length >= count / 2 ? names : null;
}

// Prepare a saved transfer to be sent to the synth, aimed at `fileName` (e.g. "Bank B").
export function retarget(messages, fileName) {
  return messages.map((m) => {
    const b = Array.from(m);
    if (b.length >= 8) b[7] = DEVICE_ALL;
    if (MODELS.includes(b[6])) b[6] = MODEL_DESKTOP; // files made for the keyboard go to the desktop as 3A
    if (b[10] === 1 && (b.length === 37 || b.length === 40)) {
      // the header's sender byte: "all" rather than the synth's own id from when it sent it
      b[11] = DEVICE_ALL;
      const spots = headerNameSpots(b);
      const at = (spots.find((s) => KNOWN_FILE.test(s.name)) || spots[0]).at;
      const name = fileName.padEnd(16, ' ').slice(0, 16);
      for (let i = 0; i < 16; i++) b[at + i] = name.charCodeAt(i);
    }
    return b;
  });
}

export class DumpReader {
  constructor() { this.reset('Upper Patch'); }

  reset(expected, { model = MODEL_DESKTOP, device = DEVICE_ALL } = {}) {
    this.model = model;
    this.device = this.sender = device;
    this.expected = expected.trim();
    this.declaredSize = 0;
    this.packets = 0;
    this.encoded = [];
    this.lastPacket = null;
    this.name = '';
    this.raw = null;
    this.error = '';
    this.header = false;
    this.complete = false;
  }

  fail(msg) {
    this.error = msg;
    this.complete = true;
    this.name = '';
    return handshake(this.sender, 0x7d, this.packets); // cancel the read, never write anything
  }

  // Feed one complete SysEx message; returns the reply to send back (or null).
  feed(bytes) {
    const b = Array.from(bytes);
    const n = b.length;
    if (this.complete || n < 6 || b[0] !== 0xf0 || b[n - 1] !== 0xf7) return null;

    // end-of-transfer / cancel handshake from the synth
    if (b[1] === 0x7e && n === 6) {
      if (!this.header) return null;
      if (b[3] === 0x7d) return this.fail('The synth cancelled the transfer.');
      if (b[3] !== 0x7b) return null;
      const raw = [];
      const e = this.encoded;
      for (let i = 0; i < e.length; i += 8) {
        for (let bit = 0; bit < 7 && i + 1 + bit < e.length; bit++) raw.push(e[i + 1 + bit] | (((e[i] >> bit) & 1) << 7));
      }
      if (raw.length < this.declaredSize || this.declaredSize < 94) return this.fail('Incomplete patch dump.');
      let name = '';
      for (let i = 78; i < 94; i += 2) {
        const first = (raw[i] >> 7) | (raw[i + 1] << 1);
        const second = raw[i] & 127;
        if (first < 32 || first > 126 || second < 32 || second > 126) return this.fail('Unsupported patch-name format.');
        name += String.fromCharCode(first, second);
      }
      this.raw = raw;
      this.name = name.trim();
      this.complete = true;
      if (!this.name) this.error = 'The patch name is empty.';
      return handshake(this.sender, 0x7f, b[4]);
    }

    const prefix = [0xf0, 0x00, 0x20, 0x32, 0x00, 0x01];
    if (n < 12 || prefix.some((v, i) => b[i] !== v) || b[6] !== this.model || b[8] !== 0x74 || b[9] !== 0x07) return null;
    for (let i = 1; i < n - 1; i++) if (b[i] > 127) return this.fail('Invalid MIDI data byte.');

    if (b[10] === 1) { // file header
      if (n !== 37 && n !== 40) return this.fail('Unsupported dump header length.');
      let file = text(b, 20, 16);
      if (file !== this.expected && n === 40) file = text(b, 23, 16);
      if (file !== this.expected) return null; // some other transfer
      if (String.fromCharCode(...b.slice(12, 16)) !== 'BIN ') return this.fail('Unsupported dump type.');
      let size = 0;
      for (let i = 0; i < 4; i++) size |= b[16 + i] << (i * 7);
      if (size < 94 || size > 8192) return this.fail('Invalid patch size.');
      this.declaredSize = size;
      this.sender = b[11] === 127 ? this.device : b[11];
      this.encoded = [];
      this.lastPacket = null;
      this.packets = 0;
      this.header = true;
      return handshake(this.sender, 0x7f, 0);
    }

    if (b[10] !== 2 || !this.header) return null; // data packet
    if (n < 16 || n !== b[12] + 16) return this.fail('Truncated data packet.');
    let checksum = 0;
    for (let i = 11; i < n - 2; i++) checksum ^= b[i];
    if ((checksum & 127) !== b[n - 2]) return this.fail('Data checksum mismatch.');
    const key = b.join(',');
    if (this.packets > 0 && b[11] === ((this.packets - 1) & 127) && key === this.lastPacket) {
      return handshake(this.sender, 0x7f, b[11]); // repeated packet: ACK again
    }
    if (b[11] !== (this.packets & 127)) return this.fail('Missing or out-of-order packet.');
    const maxEncoded = Math.floor((this.declaredSize + 6) / 7) * 8;
    if (this.encoded.length + b[12] + 1 > maxEncoded) return this.fail('Patch transfer exceeds its declared size.');
    this.encoded.push(...b.slice(13, n - 2));
    this.lastPacket = key;
    this.packets++;
    return handshake(this.sender, 0x7f, b[11]);
  }
}
