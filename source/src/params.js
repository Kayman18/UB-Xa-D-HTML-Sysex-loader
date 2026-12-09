// UB-Xa D parameters and the MIDI messages that reach them, taken from the
// UB-Xa D User Manual: "MIDI Continuous Controllers" and "MIDI NRPNs".
//
// Each control keeps a 0-127 value in the editor. `msg` says how it is sent:
//   { kind: 'cc', cc, lsb }              continuous controller (14-bit when `lsb` is given)
//   { kind: 'nrpn', n: [msb, lsb], enc } NRPN: CC 99/98 select it, CC 6/38 carry the value
//      enc 'cont'  0-127 scaled to 0-16383
//      enc 'enum'  option index -> `values[index]` (switches: off = values[0], on = values[1])
//      enc 'bit'   one bit (`bit`) of a bitmask parameter shared with other switches
//      enc 'combo' several switches encode one parameter together (see COMBOS)
//      enc 'range' 0-127 scaled to the parameter's own min..max (e.g. 0-99)
// NRPN reception over USB is on by default on the synth (Globals > USB Control > NRPN Rx).

const cc = (n, lsb) => ({ kind: 'cc', cc: n, lsb });
const nrpn = (msb, lsb, enc = 'cont', extra = {}) => ({ kind: 'nrpn', n: [msb, lsb], enc, ...extra });
const bit = (msb, lsb, b) => nrpn(msb, lsb, 'bit', { bit: b });
const onOff = (msb, lsb) => nrpn(msb, lsb, 'enum', { values: [0, 1] });
const combo = (msb, lsb) => nrpn(msb, lsb, 'combo');

const WAVES = ['Sine', 'Saw', 'Square', 'Ramp', 'S&H', 'Tri', 'Smp', 'Noise'];
const WAVE_VALUES = [0, 1, 2, 3, 4, 5, 6, 7];

const list = [
  // Manual
  ['Manual', { id: 'volume', label: 'Volume', type: 'knob', msg: cc(7, 39), def: 100, fmt: 'pct' }],
  ['Manual', { id: 'balance', label: 'Balance', type: 'knob', msg: cc(8, 40), def: 64, fmt: 'bal' }],
  ['Manual', { id: 'masterTune', label: 'Master Tune', type: 'knob', msg: cc(3, 35), def: 64, fmt: 'bip' }],
  ['Manual', { id: 'bendOsc2', label: 'OSC 2 Only', type: 'switch', msg: bit(1, 1, 0b000001), def: 0, tip: 'Pitch bend moves only oscillator 2' }],
  // Performance LFO
  ['Perf LFO', { id: 'perfRate', label: 'Rate', type: 'knob', msg: cc(76), def: 50, fmt: 'rate' }],
  ['Perf LFO', { id: 'perfTempo', label: 'Tempo Sync', type: 'switch', msg: bit(1, 7, 0b0100), def: 0 }],
  ['Perf LFO', { id: 'perfWave', label: 'Waveform', type: 'select', msg: nrpn(1, 5, 'enum', { values: WAVE_VALUES }), def: 0, options: WAVES }],
  ['Perf LFO', { id: 'perfTrig', label: 'Trig', type: 'switch', msg: bit(1, 7, 0b1000), def: 0, tip: 'LFO restarts with each key press' }],
  ['Perf LFO', { id: 'perfDepth', label: 'Depth', type: 'knob', msg: cc(78), def: 0, fmt: 'pct' }],
  ['Perf LFO', { id: 'perfOsc1', label: 'OSC 1', type: 'switch', msg: bit(1, 1, 0b000100), def: 0 }],
  ['Perf LFO', { id: 'perfOsc2', label: 'OSC 2', type: 'switch', msg: bit(1, 1, 0b001000), def: 0 }],
  ['Perf LFO', { id: 'perfLower', label: 'Lower', type: 'switch', msg: bit(1, 1, 0b100000), def: 0 }],
  ['Perf LFO', { id: 'perfUpper', label: 'Upper', type: 'switch', msg: bit(1, 1, 0b010000), def: 1 }],
  // Control
  ['Control', { id: 'portamento', label: 'Portamento', type: 'knob', msg: cc(5, 37), def: 0, fmt: 'pct' }],
  ['Control', { id: 'portaBend', label: 'Bend', type: 'knob', msg: nrpn(0, 1), def: 0, fmt: 'pct', tip: 'Portamento bend amount' }],
  ['Control', { id: 'unison', label: 'Unison', type: 'switch', msg: onOff(0, 4), def: 0 }],
  ['Control', { id: 'osc2Detune', label: 'OSC 2 Detune', type: 'knob', msg: cc(9, 41), def: 64, fmt: 'bip' }],
  ['Control', { id: 'voiceDetune', label: 'Voice Detune', type: 'knob', msg: nrpn(0, 3), def: 0, fmt: 'pct', tip: 'Spreads all voices apart' }],
  ['Control', { id: 'arpOn', label: 'Arp', type: 'switch', msg: onOff(8, 0), def: 0 }],
  ['Control', { id: 'arpHold', label: 'Hold', type: 'switch', msg: onOff(8, 2), def: 0 }],
  // Oscillators
  ['Oscillators', { id: 'osc1Freq', label: 'Frequency', type: 'knob', msg: cc(22, 54), def: 64, fmt: 'oct', steps: 5 }],
  ['Oscillators', { id: 'pulseWidth', label: 'Pulse Width', type: 'knob', msg: cc(23, 55), also: [cc(25, 57)], def: 64, fmt: 'pct', tip: 'Pulse width of both oscillators' }],
  ['Oscillators', { id: 'osc2Freq', label: 'Frequency', type: 'knob', msg: cc(24, 56), def: 64, fmt: 'semi', steps: 49 }],
  ['Oscillators', { id: 'osc1Saw', label: 'Saw', type: 'switch', msg: combo(4, 6), def: 127 }],
  ['Oscillators', { id: 'osc1Pulse', label: 'Pulse', type: 'switch', msg: combo(4, 6), def: 0 }],
  ['Oscillators', { id: 'sync', label: 'Sync', type: 'switch', msg: bit(4, 4, 0b01), def: 0 }],
  ['Oscillators', { id: 'fEnvOsc2', label: 'F-Env', type: 'switch', msg: bit(4, 4, 0b10), def: 0 }],
  ['Oscillators', { id: 'osc1InvFreq', label: 'OSC 1 LFO Inv Freq', type: 'switch', msg: bit(4, 5, 0b010), def: 0 }],
  ['Oscillators', { id: 'osc1InvPw', label: 'OSC 1 LFO Inv PW', type: 'switch', msg: bit(4, 5, 0b100), def: 0 }],
  ['Oscillators', { id: 'osc2Saw', label: 'Saw', type: 'switch', msg: combo(4, 8), def: 127, excl: 'osc2shape' }],
  ['Oscillators', { id: 'osc2Pulse', label: 'Pulse', type: 'switch', msg: combo(4, 8), def: 0, excl: 'osc2shape' }],
  // Filter
  ['Filter', { id: 'cutoff', label: 'Frequency', type: 'knob', msg: cc(26, 58), def: 90, fmt: 'pct' }],
  ['Filter', { id: 'resonance', label: 'Resonance', type: 'knob', msg: cc(27, 59), def: 10, fmt: 'pct' }],
  ['Filter', { id: 'filterMod', label: 'Modulation', type: 'knob', msg: cc(28, 60), def: 40, fmt: 'pct' }],
  ['Filter', { id: 'noise', label: 'Noise', type: 'knob', msg: cc(29, 61), def: 0, fmt: 'pct' }],
  ['Filter', { id: 'osc1Filter', label: 'OSC 1', type: 'switch', msg: bit(4, 5, 0b001), def: 127 }],
  ['Filter', { id: 'osc2Half', label: 'Half', type: 'switch', msg: combo(4, 7), def: 0, excl: 'osc2level' }],
  ['Filter', { id: 'osc2Full', label: 'Full', type: 'switch', msg: combo(4, 7), def: 127, excl: 'osc2level' }],
  ['Filter', { id: 'fourPole', label: '4 Pole', type: 'switch', msg: bit(5, 4, 0b10), def: 0 }],
  ['Filter', { id: 'track', label: 'Track', type: 'switch', msg: bit(5, 4, 0b01), def: 127 }],
  // Modulation
  ['Modulation', { id: 'lfoRate', label: 'LFO Rate', type: 'knob', msg: cc(15, 47), def: 50, fmt: 'rate' }],
  ['Modulation', { id: 'lfoTempo', label: 'Tempo Sync', type: 'switch', msg: bit(2, 5, 0b0100), def: 0 }],
  ['Modulation', { id: 'mod1Osc1', label: 'OSC 1', type: 'switch', msg: bit(2, 7, 0b001), def: 0, tip: 'Channel 1: OSC 1 frequency' }],
  ['Modulation', { id: 'mod1Osc2', label: 'OSC 2', type: 'switch', msg: bit(2, 7, 0b010), def: 0, tip: 'Channel 1: OSC 2 frequency' }],
  ['Modulation', { id: 'mod1Filter', label: 'Filter', type: 'switch', msg: bit(2, 7, 0b100), def: 0, tip: 'Channel 1: filter frequency' }],
  ['Modulation', { id: 'quant1', label: 'Quantize 1', type: 'switch', msg: bit(2, 8, 0b01), def: 0 }],
  ['Modulation', { id: 'invert1', label: 'Invert 1', type: 'switch', msg: bit(2, 8, 0b10), def: 0 }],
  ['Modulation', { id: 'lfoEnvMod', label: 'LFO Env Mod', type: 'switch', msg: bit(2, 5, 0b0010), def: 0 }],
  ['Modulation', { id: 'depth1', label: 'Depth 1', type: 'knob', msg: cc(20, 52), def: 0, fmt: 'pct', tip: 'Channel 1 (frequency) amount' }],
  ['Modulation', { id: 'lfoPhase', label: 'LFO Phase', type: 'knob', msg: nrpn(2, 2), def: 0, fmt: 'deg' }],
  ['Modulation', { id: 'lfoWave', label: 'Waveform', type: 'select', msg: nrpn(2, 6, 'enum', { values: WAVE_VALUES }), def: 0, options: WAVES }],
  ['Modulation', { id: 'lfoTrig', label: 'Trig', type: 'switch', msg: bit(2, 5, 0b1000), def: 0 }],
  ['Modulation', { id: 'mod2Osc1', label: 'OSC 1', type: 'switch', msg: bit(2, 9, 0b001), def: 0, tip: 'Channel 2: OSC 1 pulse width' }],
  ['Modulation', { id: 'mod2Osc2', label: 'OSC 2', type: 'switch', msg: bit(2, 9, 0b010), def: 0, tip: 'Channel 2: OSC 2 pulse width' }],
  ['Modulation', { id: 'mod2Vol', label: 'Volume', type: 'switch', msg: bit(2, 9, 0b100), def: 0, tip: 'Channel 2: volume' }],
  ['Modulation', { id: 'quant2', label: 'Quantize 2', type: 'switch', msg: bit(2, 10, 0b01), def: 0 }],
  ['Modulation', { id: 'invert2', label: 'Invert 2', type: 'switch', msg: bit(2, 10, 0b10), def: 0 }],
  ['Modulation', { id: 'lfoTrack', label: 'LFO Track', type: 'switch', msg: bit(2, 5, 0b0001), def: 0 }],
  ['Modulation', { id: 'depth2', label: 'Depth 2', type: 'knob', msg: cc(21, 53), def: 0, fmt: 'pct', tip: 'Channel 2 (pulse width) amount' }],
  // Envelopes
  ['Filter Envelope', { id: 'fAttack', label: 'Attack', type: 'knob', msg: cc(85), def: 0, fmt: 'pct' }],
  ['Filter Envelope', { id: 'fDecay', label: 'Decay', type: 'knob', msg: cc(86), def: 50, fmt: 'pct' }],
  ['Filter Envelope', { id: 'fSustain', label: 'Sustain', type: 'knob', msg: cc(87), def: 60, fmt: 'pct' }],
  ['Filter Envelope', { id: 'fRelease', label: 'Release', type: 'knob', msg: cc(88), def: 30, fmt: 'pct' }],
  ['Filter Envelope', { id: 'mod1Delay', label: 'Mod 1 Delay', type: 'knob', msg: nrpn(3, 9), def: 0, fmt: 'sec' }],
  ['Filter Envelope', { id: 'mod1Attack', label: 'Mod 1 Attack', type: 'knob', msg: nrpn(3, 8), def: 0, fmt: 'sec' }],
  ['Filter Envelope', { id: 'trigPoint', label: 'Trig Point', type: 'knob', msg: nrpn(2, 0), def: 0, fmt: 'pct' }],
  ['Loudness Envelope', { id: 'aAttack', label: 'Attack', type: 'knob', msg: cc(89), def: 0, fmt: 'pct' }],
  ['Loudness Envelope', { id: 'aDecay', label: 'Decay', type: 'knob', msg: cc(90), def: 50, fmt: 'pct' }],
  ['Loudness Envelope', { id: 'aSustain', label: 'Sustain', type: 'knob', msg: cc(102), def: 127, fmt: 'pct' }],
  ['Loudness Envelope', { id: 'aRelease', label: 'Release', type: 'knob', msg: cc(103), def: 30, fmt: 'pct' }],
  ['Loudness Envelope', { id: 'mod2Delay', label: 'Mod 2 Delay', type: 'knob', msg: nrpn(3, 11), def: 0, fmt: 'sec' }],
  ['Loudness Envelope', { id: 'mod2Attack', label: 'Mod 2 Attack', type: 'knob', msg: nrpn(3, 10), def: 0, fmt: 'sec' }],
  // Arpeggiator settings (Shift + Arp on the synth)
  ['Arpeggiator', { id: 'arpMode', label: 'Mode', type: 'select', msg: nrpn(8, 1, 'enum', { values: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }), def: 0,
    options: ['Up', 'Down', 'Incl', 'Excl', 'Rand', 'Order', 'Up×2', 'Dn×2', 'Up×3', 'Dn×3', 'Up2/3', 'Dn2/3'] }],
  ['Arpeggiator', { id: 'arpTime', label: 'Note Value', type: 'select', msg: nrpn(8, 3, 'enum', { values: [0, 1, 2, 3, 4, 5, 6] }), def: 21, /* 1/8 */
    options: ['1/4', '1/8', '1/16', '1/32', '1/4T', '1/8T', '1/16T'] }],
  ['Arpeggiator', { id: 'arpGate', label: 'Gate', type: 'knob', msg: nrpn(8, 4, 'range', { min: 0, max: 99 }), def: 64, fmt: 'range' }],
  ['Arpeggiator', { id: 'arpOctave', label: 'Octaves', type: 'knob', msg: nrpn(8, 6, 'range', { min: 1, max: 6 }), def: 0, fmt: 'range', steps: 6 }],
  ['Arpeggiator', { id: 'arpSwing', label: 'Swing', type: 'knob', msg: nrpn(8, 7, 'range', { min: 0, max: 10 }), def: 0, fmt: 'range', steps: 11 }],
  ['Arpeggiator', { id: 'arpRepeat', label: 'Repeat', type: 'knob', msg: nrpn(8, 8, 'range', { min: 0, max: 10 }), def: 0, fmt: 'range', steps: 11 }],
  ['Arpeggiator', { id: 'arpSync', label: 'Retrigger', type: 'switch', msg: onOff(8, 5), def: 0, tip: 'Off: follows the global clock. On: restarts with each new chord' }],
  ['Loudness Envelope', { id: 'pedalRelease', label: 'Pedal Release', type: 'knob', msg: nrpn(3, 12), def: 0, fmt: 'pct' }],
];

// Mod matrix: 8 buses, each a source, a destination and a signed amount (NRPN bank 6).
export const MM_SOURCES = ['Off', 'Channel Pressure', 'Poly Aftertouch', 'Breath', 'Mod 1 Envelope', 'Mod 2 Envelope',
  'Mod Channel 1', 'Mod Channel 2', 'Expression', 'Cutoff', 'Filter Envelope', 'Key Track', 'Key Track Poly',
  'Loudness Envelope', 'Main LFO', 'Secondary LFO', 'Noise', 'Mod Wheel', 'Oscillator 1', 'Oscillator 2',
  'Pulse Width 1', 'Pulse Width 2', 'Pitch Bend', 'Resonance', 'Voice Slewer', 'Performance Channel',
  'Panning Left', 'Panning Right', 'Velocity', 'Spread', 'General Purpose 1', 'General Purpose 2',
  'General Purpose 3', 'General Purpose 4', 'Mod Wheel Up', 'Mod Wheel Down', 'MPE Timbre', 'MPE Pitch',
  'MPE Pressure', '8 Left / 8 Right', 'Flip Flop', 'Spiral'];
export const MM_DESTS = ['Off', 'Butter Input', 'Filter Env Attack', 'Filter Env Decay', 'Filter Frequency',
  'Filter Modulation', 'Noise', 'Filter Env Release', 'Resonance', 'Filter Env Sustain', 'Loudness Attack',
  'Loudness Decay', 'Loudness Release', 'Loudness Sustain', 'Mod 1 Amount', 'Mod 2 Amount', 'LFO Phase',
  'LFO Rate', 'OSC 1 Pulse Width', 'OSC 1 Transpose', 'OSC 2 Detune', 'OSC 2 Pulse Width', 'OSC 2 Transpose',
  'Panning', 'Portamento', 'Perf LFO Amount', 'Perf LFO Rate', 'Master Tune', 'Voice Detune', 'Volume',
  'Cutoff LFO', 'OSC 1 Modulation', 'OSC 1 F-Env', 'OSC 2 Modulation', 'OSC 2 F-Env', 'PW 1 Modulation',
  'PW 2 Modulation', 'Pan Left Modulation', 'Pan Right Modulation'];
const idx = (n) => Array.from({ length: n }, (_, i) => i);
for (let b = 1; b <= 8; b++) {
  list.push(['Mod Matrix', { id: `mm${b}Src`, label: `Bus ${b} Source`, type: 'select', msg: nrpn(6, 8 + (b - 1) * 2, 'enum', { values: idx(MM_SOURCES.length) }), def: 0, options: MM_SOURCES }]);
  list.push(['Mod Matrix', { id: `mm${b}Dst`, label: `Bus ${b} Destination`, type: 'select', msg: nrpn(6, 9 + (b - 1) * 2, 'enum', { values: idx(MM_DESTS.length) }), def: 0, options: MM_DESTS }]);
  list.push(['Mod Matrix', { id: `mm${b}Amt`, label: `Bus ${b} Amount`, type: 'knob', msg: nrpn(6, b - 1), def: 64, fmt: 'bipct' }]);
}
// Sequencer + tempo
list.push(['Sequencer', { id: 'seqTime', label: 'Note Value', type: 'select', msg: nrpn(19, 1, 'enum', { values: [0, 1, 2, 3, 4, 5, 6] }), def: 42, /* 1/16 */ options: ['1/4', '1/8', '1/16', '1/32', '1/4T', '1/8T', '1/16T'] }]);
list.push(['Sequencer', { id: 'seqGate', label: 'Gate', type: 'knob', msg: nrpn(19, 2, 'range', { min: 0, max: 99 }), def: 64, fmt: 'range' }]);
list.push(['Sequencer', { id: 'seqSync', label: 'Retrigger', type: 'switch', msg: onOff(19, 3), def: 0, tip: 'Off: follows the global clock. On: restarts with each key' }]);
list.push(['Sequencer', { id: 'patchTempo', label: 'Tempo', type: 'knob', msg: nrpn(9, 1, 'range', { min: 40, max: 240 }), def: 51, fmt: 'bpm', steps: 201, tip: 'This sound\'s tempo for the arpeggiator, sequencer and tempo-synced LFOs' }]);
// Vintage (atrophy) character and knob range — synth-wide settings (UIAtrophyProfileNumber 7:13,
// UIVintageKnobs 7:8 in the manual's NRPN table).
list.push(['Vintage', { id: 'vintage', label: 'Vintage', type: 'select', msg: nrpn(7, 13, 'enum', { values: [0, 1, 2, 3, 4, 5, 6, 7] }), def: 0,
  options: ['OB-Xa', 'OB-8', 'Creamy', 'Broken', 'Gnarly', 'Bright', 'Modern', 'Stereo'], tip: 'Ageing character of the voices (synth-wide)' }]);
list.push(['Vintage', { id: 'knobRange', label: 'Purism Knobs', type: 'switch', msg: onOff(7, 8), def: 0,
  tip: 'On: controls work only from 9 to 3 o\'clock like the original; off: Extended range (synth-wide)' }]);
// Voices
list.push(['Voices', { id: 'polyVoices', label: 'Poly Voices', type: 'knob', msg: nrpn(0, 5, 'range', { min: 1, max: 8 }), def: 127, fmt: 'range', steps: 8, tip: 'Voices per layer when not in unison' }]);
list.push(['Voices', { id: 'unisonPriority', label: 'Unison Priority', type: 'select', msg: nrpn(0, 9, 'enum', { values: [0, 1, 2] }), def: 0, options: ['Low', 'High', 'Last'], tip: 'Which note wins in Unison (synth-wide setting)' }]);
list.push(['Voices', { id: 'portaExp', label: 'Exp Glide', type: 'switch', msg: bit(0, 7, 0b1000), def: 0, tip: 'Exponential portamento curve (synth-wide setting)' }]);
list.push(['Voices', { id: 'portaQuant', label: 'Quant Glide', type: 'switch', msg: bit(0, 7, 0b0010), def: 0, tip: 'Portamento glides in semitone steps (synth-wide setting)' }]);
list.push(['Voices', { id: 'unisonVoices', label: 'Unison Voices', type: 'knob', msg: nrpn(0, 6, 'range', { min: 1, max: 16 }), def: 127, fmt: 'range', steps: 16, tip: 'How many voices stack in Unison' }]);

export const ALL_CONTROLS = list.map(([section, c]) => ({ ...c, section }));
export const byId = Object.fromEntries(ALL_CONTROLS.map((c) => [c.id, c]));

export const nrpnKey = (c) => (c.msg.kind === 'nrpn' ? `${c.msg.n[0]}:${c.msg.n[1]}` : null);

// Parameters that several switches share.
const on = (p, id) => p[id] >= 64;
export const COMBOS = {
  // OSC 1 shape: Pulse (0), Saw (1), Tri (2). Saw + Pulse together = Triangle.
  '4:6': {
    encode: (p) => (on(p, 'osc1Saw') && on(p, 'osc1Pulse') ? 2 : on(p, 'osc1Saw') ? 1 : on(p, 'osc1Pulse') ? 0 : 2),
    decode: (v) => (v === 0 ? { osc1Saw: 0, osc1Pulse: 127 } : v === 1 ? { osc1Saw: 127, osc1Pulse: 0 } : { osc1Saw: 127, osc1Pulse: 127 }),
  },
  // OSC 2 shape: Pulse (0), Saw (1), Tri (2). Both switches off = Triangle.
  '4:8': {
    encode: (p) => (on(p, 'osc2Saw') ? 1 : on(p, 'osc2Pulse') ? 0 : 2),
    decode: (v) => (v === 0 ? { osc2Saw: 0, osc2Pulse: 127 } : v === 1 ? { osc2Saw: 127, osc2Pulse: 0 } : { osc2Saw: 0, osc2Pulse: 0 }),
  },
  // OSC 2 level into the filter: Half (0), Full (1), Off (2).
  '4:7': {
    encode: (p) => (on(p, 'osc2Full') ? 1 : on(p, 'osc2Half') ? 0 : 2),
    decode: (v) => (v === 0 ? { osc2Half: 127, osc2Full: 0 } : v === 1 ? { osc2Half: 0, osc2Full: 127 } : { osc2Half: 0, osc2Full: 0 }),
  },
};

// Only plain CC controls can be re-mapped by the user; NRPNs are fixed by the synth.
export const DEFAULT_CC = Object.fromEntries(
  ALL_CONTROLS.filter((c) => c.msg.kind === 'cc').map((c) => [c.id, c.msg.cc]),
);
export const DEFAULT_PATCH = Object.fromEntries(ALL_CONTROLS.map((c) => [c.id, c.def]));

export function optionToValue(index, count) {
  if (count <= 1) return 0;
  return Math.round((index * 127) / (count - 1));
}
export function valueToOption(value, count) {
  if (count <= 1) return 0;
  return Math.max(0, Math.min(count - 1, Math.round((value * (count - 1)) / 127)));
}
export function snap(value, steps) {
  if (!steps) return value;
  const idx = Math.round((value * (steps - 1)) / 127);
  return Math.round((idx * 127) / (steps - 1));
}

// 0-127 <-> 0-16383 with 64 landing exactly on the synth's midpoint 8192.
export const to14 = (v) => (v <= 64 ? v * 128 : Math.round(8192 + ((v - 64) * 8191) / 63));
export const from14 = (v) => (v <= 8192 ? Math.round(v / 128) : Math.round(64 + ((v - 8192) * 63) / 8191));

export function msgLabel(c, ccOverride) {
  const m = c.msg;
  if (m.kind === 'cc') {
    const n = ccOverride ?? m.cc;
    return n < 0 ? 'off' : `CC ${n}`;
  }
  return `NRPN ${m.n[0]}:${m.n[1]}`;
}

export function formatValue(c, v) {
  if (c.type === 'switch') return v >= 64 ? 'On' : 'Off';
  if (c.type === 'select') return c.options[valueToOption(v, c.options.length)];
  switch (c.fmt) {
    case 'pct':
      return `${Math.round((v / 127) * 100)}%`;
    case 'bip': {
      const d = v - 64;
      return d === 0 ? '0' : d > 0 ? `+${d}` : `${d}`;
    }
    case 'bal': {
      const d = v - 64;
      return d === 0 ? 'Centre' : d < 0 ? `Lower ${-d}` : `Upper ${d}`;
    }
    case 'rate': {
      const hz = 0.06 * Math.pow(50 / 0.06, v / 127);
      return hz < 1 ? `${hz.toFixed(2)} Hz` : hz < 10 ? `${hz.toFixed(1)} Hz` : `${Math.round(hz)} Hz`;
    }
    case 'range': {
      const { min, max } = c.msg;
      return String(min + Math.round((v * (max - min)) / 127));
    }
    case 'bipct': {
      const d = v - 64;
      const pct = Math.round(d < 0 ? (d / 64) * 100 : (d / 63) * 100);
      return pct === 0 ? '0%' : `${pct > 0 ? '+' : ''}${pct}%`;
    }
    case 'bpm':
      return `${40 + Math.round((v * 200) / 127)} BPM`;
    case 'sec':
      return `${((v / 127) * 3.5).toFixed(2)} s`;
    case 'deg':
      return `${Math.round((v / 127) * 360)} deg`;
    case 'oct': {
      const o = Math.round((v * (c.steps - 1)) / 127) - 2;
      return o === 0 ? '0 oct' : `${o > 0 ? '+' : ''}${o} oct`;
    }
    case 'semi': {
      const s = Math.round((v * (c.steps - 1)) / 127) - 24;
      return s === 0 ? '0 semi' : `${s > 0 ? '+' : ''}${s} semi`;
    }
    default:
      return String(v);
  }
}
