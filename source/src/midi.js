// Small wrapper over the browser's Web MIDI API. The UB-Xa D is a USB class
// compliant MIDI device, so it shows up as a MIDI port with no driver.

export class Midi {
  constructor() {
    this.access = null;
    this.output = null;
    this.input = null;
    this.channel = 0; // 0-15
    this.onMessage = () => {};
    this.onPortsChanged = () => {};
    this.onSent = () => {};
    this.onError = () => {};
    this.extraInputs = [];
    // count everything that arrives, per port, so missing data can be traced
    this.stats = {};
    this._handler = (e) => {
      const name = e.currentTarget?.name || e.target?.name || '?';
      const st = (this.stats[name] ||= { count: 0, sysex: 0, last: 0 });
      st.count++;
      st.last = Date.now();
      if (e.data[0] === 0xf0) st.sysex++;
      this.onMessage(e.data, name);
    };
  }

  static supported() {
    return typeof navigator !== 'undefined' && 'requestMIDIAccess' in navigator;
  }

  async connect() {
    // SysEx is needed to receive the synth's bank dumps (patch names) and send backups back.
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: true });
      this.sysex = true;
    } catch {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.sysex = false;
    }
    this.access.onstatechange = () => this.onPortsChanged();
    return this.access;
  }

  outputs() {
    return this.access ? [...this.access.outputs.values()] : [];
  }
  inputs() {
    return this.access ? [...this.access.inputs.values()] : [];
  }

  selectOutput(id) {
    this.output = this.outputs().find((p) => p.id === id) || null;
  }

  // Also listen to the synth's other ports (it can show up as "...MIDI 1" and "...MIDI 2";
  // bank dumps may come out of a different one than the knobs).
  listenAlso(ports) {
    for (const p of this.extraInputs) p.removeEventListener('midimessage', this._handler);
    this.extraInputs = ports.filter((p) => p !== this.input);
    for (const p of this.extraInputs) p.addEventListener('midimessage', this._handler);
  }

  selectInput(id) {
    if (this.input) this.input.removeEventListener('midimessage', this._handler);
    this.input = this.inputs().find((p) => p.id === id) || null;
    if (this.input) this.input.addEventListener('midimessage', this._handler);
  }

  send(bytes) {
    if (!this.output) return false;
    try {
      this.output.send(bytes);
      if (!this._mute) this.onSent(describe(bytes));
      return true;
    } catch (err) {
      console.warn('MIDI send failed', err);
      this.onError(err);
      return false;
    }
  }

  cc(num, value) {
    return this.send([0xb0 | this.channel, num & 0x7f, value & 0x7f]);
  }
  // 14-bit controller: MSB on `msb`, LSB on `lsb` (value 0-16383)
  cc14(msb, lsb, value) {
    this._mute = true;
    this.cc(msb, (value >> 7) & 0x7f);
    const ok = this.cc(lsb, value & 0x7f);
    this._mute = false;
    if (ok) this.onSent(`Ch${this.channel + 1} CC ${msb}/${lsb} = ${value}`);
    return ok;
  }
  // NRPN: select parameter with CC 99/98, then data entry CC 6 (MSB) and 38 (LSB)
  nrpn(paramMsb, paramLsb, value) {
    this._mute = true;
    this.cc(99, paramMsb);
    this.cc(98, paramLsb);
    this.cc(6, (value >> 7) & 0x7f);
    const ok = this.cc(38, value & 0x7f);
    this._mute = false;
    if (ok) this.onSent(`Ch${this.channel + 1} NRPN ${paramMsb}:${paramLsb} = ${value}`);
    return ok;
  }
  noteOn(note, vel) {
    return this.send([0x90 | this.channel, note & 0x7f, vel & 0x7f]);
  }
  noteOff(note) {
    return this.send([0x80 | this.channel, note & 0x7f, 0]);
  }
  bend(value) {
    const v = Math.max(-8192, Math.min(8191, value)) + 8192;
    return this.send([0xe0 | this.channel, v & 0x7f, (v >> 7) & 0x7f]);
  }
  // bankStyle 'msb': bank in CC 0 (CC 32 = 0); 'lsb': bank in CC 32 (CC 0 = 0)
  //   'lsb'  CC 0 = 0, CC 32 = bank   'msb'  CC 0 = bank, CC 32 = 0   'both'  bank in both
  program(bank, prog, bankStyle = 'msb') {
    const b = bank & 0x7f;
    this.send([0xb0 | this.channel, 0, bankStyle === 'msb' || bankStyle === 'both' ? b : 0]);
    this.send([0xb0 | this.channel, 32, bankStyle === 'lsb' || bankStyle === 'both' ? b : 0]);
    return this.send([0xc0 | this.channel, prog & 0x7f]);
  }
  realtime(byte) {
    return this.send([byte]);
  }
  panic() {
    this.send([0xb0 | this.channel, 123, 0]);
    return this.send([0xb0 | this.channel, 120, 0]);
  }
}

export function describe(bytes) {
  const [s, a = 0, b = 0] = bytes;
  const type = s & 0xf0;
  const ch = (s & 0x0f) + 1;
  switch (type) {
    case 0x80: return `Ch${ch} Note off ${a}`;
    case 0x90: return b ? `Ch${ch} Note on ${a} vel ${b}` : `Ch${ch} Note off ${a}`;
    case 0xb0: return `Ch${ch} CC ${a} = ${b}`;
    case 0xc0: return `Ch${ch} Program ${a + 1}`;
    case 0xd0: return `Ch${ch} Aftertouch ${a}`;
    case 0xe0: return `Ch${ch} Pitch bend ${((b << 7) | a) - 8192}`;
    case 0xf0: return ({ 0xfa: 'Start', 0xfb: 'Continue', 0xfc: 'Stop' })[s] || bytes.map((x) => x.toString(16).padStart(2, '0')).join(' ');
    default: return bytes.map((x) => x.toString(16).padStart(2, '0')).join(' ');
  }
}
