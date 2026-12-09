// How the controls sit on the front panel, column by column, following the
// panel drawing in the manual. Every column has four rows of the same height;
// the wide columns put a second heading (Modulation, Envelopes) between rows 2
// and 3, and the narrow columns leave that gap empty, so all rows line up.
//
// A cell is { id, shift } (a control and the one SHIFT swaps it to),
// or { action, label } for editor buttons that aren't synth parameters.

// The synth keeps these behind Shift + Arp; the editor shows them in a strip of their own.
export const ARP_ROW = {
  cells: [
    { id: 'arpMode' }, { id: 'arpTime' }, { id: 'arpGate' }, { id: 'arpOctave' },
    { id: 'arpSwing' }, { id: 'arpRepeat' }, { id: 'arpSync' },
  ],
};

export const SEQ_ROW = {
  cells: [
    { action: 'seq-play', label: 'Play' }, { action: 'seq-stop', label: 'Stop' },
    { id: 'seqTime' }, { id: 'seqGate' }, { id: 'seqSync' }, { id: 'patchTempo' },
  ],
  note: 'Play / Stop send MIDI Start / Stop',
};

export const VOICE_ROW = { cells: [{ id: 'polyVoices' }, { id: 'unisonVoices' }, { id: 'unisonPriority' }] };
export const GLIDE_ROW = { cells: [{ id: 'portaExp' }, { id: 'portaQuant' }], note: 'Glide · synth-wide' };
export const VINTAGE_ROW = { cells: [{ id: 'vintage' }, { id: 'knobRange' }], note: 'Vintage · synth-wide' };

export const PANEL = [
  {
    id: 'keyboard', title: 'Keyboard', width: 'narrow',
    rows: [
      { cells: [{ action: 'copy-layer', label: 'Copy' }, { action: 'panic', label: 'Panic' }], note: 'Sound' },
      { cells: [{ action: 'layer-lower', label: 'Lower' }, { action: 'layer-upper', label: 'Upper' }], note: 'Edit' },
      { cells: [{ action: 'oct-down', label: 'Down' }, { action: 'oct-up', label: 'Up' }], note: 'Transpose' },
      { cells: [{ action: 'test', label: 'Test' }, { action: 'sync', label: 'Sync' }], note: 'MIDI' },
    ],
  },
  {
    id: 'manual', title: 'Manual', width: 'narrow',
    rows: [
      { cells: [{ id: 'volume' }] },
      { cells: [{ id: 'balance' }] },
      { cells: [{ id: 'masterTune' }] },
      { cells: [{ id: 'bendOsc2' }], note: 'Bend' },
    ],
  },
  {
    id: 'perf', title: 'Perf LFO', width: 'narrow',
    rows: [
      { cells: [{ id: 'perfRate', shift: 'perfTempo' }] },
      { cells: [{ id: 'perfWave', shift: 'perfTrig' }] },
      { cells: [{ id: 'perfDepth' }] },
      { cells: [{ id: 'perfOsc1' }, { id: 'perfOsc2' }] },
    ],
  },
  {
    id: 'control', title: 'Control', width: 'narrow',
    rows: [
      { cells: [{ id: 'portamento', shift: 'portaBend' }] },
      { cells: [{ id: 'unison' }] },
      { cells: [{ id: 'osc2Detune', shift: 'voiceDetune' }] },
      { cells: [{ id: 'perfLower' }, { id: 'perfUpper' }], note: 'Perf LFO' },
    ],
  },
  {
    id: 'oscmod', title: 'Oscillators', subtitle: 'Modulation', width: 'wide',
    rows: [
      { cells: [{ id: 'osc1Freq', top: '1' }, { id: 'pulseWidth', top: '1 + 2' }, { id: 'osc2Freq', top: '2' }] },
      {
        cells: [
          { id: 'osc1Saw', group: 'osc1' }, { id: 'osc1Pulse', group: 'osc1' },
          { id: 'sync', shift: 'osc1InvFreq', group: 'osc2' }, { id: 'fEnvOsc2', shift: 'osc1InvPw', group: 'osc2' },
          { id: 'osc2Saw', group: 'osc3' }, { id: 'osc2Pulse', group: 'osc3' },
        ],
        groups: { osc1: 'Waveform 1', osc2: 'OSC 2', osc3: 'Waveform 2' },
      },
      {
        cells: [
          { id: 'lfoRate', shift: 'lfoTempo' },
          { id: 'mod1Osc1', shift: 'quant1' }, { id: 'mod1Osc2', shift: 'invert1' }, { id: 'mod1Filter', shift: 'lfoEnvMod' },
          { id: 'depth1', shift: 'lfoPhase' },
        ],
        note: 'Channel 1 · frequency',
      },
      {
        cells: [
          { id: 'lfoWave', shift: 'lfoTrig' },
          { id: 'mod2Osc1', shift: 'quant2' }, { id: 'mod2Osc2', shift: 'invert2' }, { id: 'mod2Vol', shift: 'lfoTrack' },
          { id: 'depth2' },
        ],
        note: 'Channel 2 · pulse width',
      },
    ],
  },
  {
    id: 'filterenv', title: 'Filter', subtitle: 'Envelopes', width: 'wide',
    rows: [
      { cells: [{ id: 'cutoff' }, { id: 'resonance' }, { id: 'filterMod' }, { id: 'noise' }] },
      {
        cells: [
          { id: 'osc1Filter' }, { id: 'osc2Half', group: 'lvl' }, { id: 'osc2Full', group: 'lvl' },
          { id: 'fourPole' }, { id: 'track' },
        ],
        groups: { lvl: 'OSC 2' },
      },
      {
        cells: [{ id: 'fAttack', shift: 'mod1Delay' }, { id: 'fDecay', shift: 'mod1Attack' }, { id: 'fSustain' }, { id: 'fRelease', shift: 'trigPoint' }],
        heading: 'Filter Envelope',
      },
      {
        cells: [{ id: 'aAttack', shift: 'mod2Delay' }, { id: 'aDecay', shift: 'mod2Attack' }, { id: 'aSustain' }, { id: 'aRelease', shift: 'pedalRelease' }],
        heading: 'Loudness Envelope',
      },
    ],
  },
];
