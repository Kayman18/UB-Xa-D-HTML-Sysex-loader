# UB-Xa D HTML SysEx Loader & Editor

I got very frustrated with the current ways to send sysex patches to my  UB-Xa-D and the tools being windows only. Created with Claude AI, you can preview sounds, send and receive sysex banks to and from your UB-Xa-D, even on linux.

A front-panel editor and patch librarian for the **Behringer UB-Xa D** desktop synthesizer that runs in your web browser. It talks to the synth over USB MIDI — no drivers, no install: open one HTML file in Chrome or Edge and play.



![Front panel](docs/panel.png)

![Patch panel](docs/patches.png)

## What it does

**Front panel**
- Every knob, switch and second (Shift) function of the UB-Xa D, laid out like the real panel.
- Knobs send the synth's own CC numbers (14-bit where the synth supports it); switches, waveforms and Shift functions use its NRPNs — all taken from the UB-Xa D user manual's MIDI tables.
- Upper and Lower layers on their own MIDI channels, Compare, Undo/Redo, Random/Initial, a 3-octave play keyboard with bend and mod wheels.
- Pages for the arpeggiator and sequencer settings, tempo, voices and unison, glide, the 8 Vintage profiles, and the 8-slot mod matrix.

**Patches (SysEx)**
- Reads the name of every stored patch from the synth (`PatchX A000` … `D127`) without changing what it's playing, and keeps them in the browser.
- Receives whole banks (one button per bank, or all four) and saves them as `.syx` backups.
- Sends patches and banks back to the synth, checking each one by reading it back.
- **Write** the current sound (with your edits) into any slot, with a new name.
- Rename stored patches.
- Opens `.syx` patch files — including files made for the UB-Xa keyboard, which are converted for the desktop automatically. *Try it* plays a patch without storing it.
- Optional "Learn patch layout": after a one-time setup, the knobs follow whatever patch you load.

## How to use it

1. Connect the UB-Xa D by USB and switch it on.
2. Open `index.html` (or the release file `UB-Xa-D-Editor.html`) in **Google Chrome** or **Microsoft Edge**. Safari doesn't support Web MIDI.
3. When the browser asks to control your MIDI devices, choose **Allow** (full control is needed for patch transfers).
4. The editor finds the synth by itself. Turn knobs on screen and the synth follows.

Click the display (or **Patches**) for the patch browser:
- **Synth banks** — names, receive/send banks, send or write single patches.
- **Patch files (.syx)** — open files or a whole folder, try patches, write them to slots, or send a whole file to a bank.
- **Tools** — learn the patch layout, save/load names, connection details.

### Synth settings

The editor switches these on for you when needed (Shift + 1, USB/MIDI on the synth):
- **Program Change Rx/Tx** — off from the factory; needed to change patches.
- **USB CC / NRPN Rx** — on from the factory.

Default channels are Upper 1 and Lower 2, matching the synth.

## Building from source

The editor is plain JavaScript built with [Vite](https://vitejs.dev) into a single self-contained HTML file. The source is in the `source` folder:

```
cd source
npm install
npm run build      # writes dist/index.html
```

`src/params.js` holds the MIDI map, `src/ubxa.js` the SysEx transfer protocol, `src/main.js` the editor.

## Notes on the SysEx protocol

Learned from the synth itself and from an earlier project by the same author:
- Request a file: `F0 00 20 32 00 01 3A 7F 74 07 03 7F "BIN " <16-char name> F7` — names are `Upper Patch`, `Lower Patch`, `PatchX A000` … `PatchX D127`.
- A transfer is a header (`… 74 07 01 …`), 7-bit packed data packets (`… 74 07 02 <n> <len> … <xor> F7`, checksum from the packet number), and an end marker `F0 7E <dev> 7B <n> F7`.
- Answers: `F0 7E <dev> 7F nn F7` = received, `7E` = checksum wrong (resend), `7D` = cancel.
- Patches are 739 bytes; the 16-letter name is at bytes 78–93, two letters per byte pair.
- Model byte `3A` = UB-Xa D desktop, `21` = UB-Xa keyboard (same patch format).

## Disclaimer

Unofficial and not affiliated with Behringer or Music Tribe. Behringer and UB-Xa are trademarks of their respective owners. Sending patches overwrites the slots you choose — keep backups.
