/*
 * SPDX-License-Identifier: Apache-2.0
 * Copyright (c) Akustikrausch — yamaha-smaf-player
 *
 * TypeScript port of src/ma_player.h and src/ma_player.cpp from
 * yamaha-smaf-player (https://github.com/akustikrausch/yamaha-smaf-player),
 * Apache License 2.0. See NOTICE.md in this directory.
 *
 * This port also includes the format-0x03 decoder (decodeMobile3) that was
 * added to the local C++ working tree and is not present upstream.
 */

/**
 * ma-player.ts -- the smaf playback engine. turns a parsed SmafFile into
 * sound.
 * ----------------------------------------------------------------------------
 * the flow, once the container is parsed:
 *   1. collect voice patches from every setup/inline exclusive into a table
 *      keyed by (bank, program[, drum-note]).
 *   2. decode each score track's event stream (handyphone OR mobile,
 *      huffman-inflated if needed) into ONE flat, time-sorted event list,
 *      absolute in output samples. octave-shift + running velocity are
 *      resolved here.
 *   3. render: walk a sample clock, fire due events (note-on allocates an
 *      fm voice from a pool, note-off releases it, cc/pc/bend update
 *      channel state), sum every live voice to stereo with per-channel
 *      pan/volume.
 *
 * timing is purely metric (smaf has no tempo events): event_ms =
 * sum(duration * timebase_ms), note length = gate * timebase_ms. so 1 tick
 * maps cleanly to milliseconds and then to samples at the output rate.
 */

import { SmafFile, TrackChunk } from "./smaf-file";
import {
  FmEnvelope,
  FmOpPatch,
  FmVoice,
  FmVoicePatch,
  createFmOpPatch,
} from "./ma-fm-core";
import { ParsedVoice, parseVoiceExclusive } from "./smaf-voice";
import { YamahaAdpcm } from "./yamaha-adpcm";

const kSafetySeconds = 600.0; // hard cap so a broken loop can't hang
const kMaxEvents = 400000; // total decoded-event ceiling (anti-DoS)

function be32(d: Uint8Array, p: number): number {
  return ((d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]) >>> 0;
}

/** Byte cursor emulating the C++ pointer walks in the original decoders. */
class Cursor {
  pos: number;
  constructor(
    public data: Uint8Array,
    public end: number,
    pos = 0,
  ) {
    this.pos = pos;
  }
  get remaining(): number {
    return this.end - this.pos;
  }
  atEnd(): boolean {
    return this.pos >= this.end;
  }
  peek(): number {
    return this.data[this.pos];
  }
  next(): number {
    return this.data[this.pos++];
  }
}

// handyphone variable length (form a): 1 or 2 bytes.
// b0 < 0x80 -> b0 ; else -> ((b0 & 0x7f) + 1) << 7 | b1.
function readVarHps(c: Cursor): number {
  if (c.pos >= c.end) return 0;
  const b0 = c.next();
  if (b0 < 0x80) return b0;
  if (c.pos >= c.end) return b0 & 0x7f;
  const b1 = c.next();
  return (((b0 & 0x7f) + 1) << 7) | b1;
}

// mobile / midi variable length quantity: 7 bits per byte, msb = continue.
function readVlq(c: Cursor): number {
  let v = 0;
  let guard = 0;
  while (c.pos < c.end && guard++ < 5) {
    const b = c.next();
    v = (v << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return v;
}

/**
 * huffman (okumura tree) inflate for mobile format-0x01 sequence bodies.
 * returns the decoded bytes, or empty on malformed input.
 */
export function smafHuffmanInflate(p: Uint8Array, n: number): Uint8Array {
  const out: number[] = [];
  if (n < 4) return new Uint8Array(0);
  const decoded = be32(p, 0);
  // ringtone sequences are small; an 8 MB decoded ceiling blocks the
  // "6-byte body claims 64 MB output" amplification a fuzzer loves.
  if (decoded === 0 || decoded > 8 * 1024 * 1024) return new Uint8Array(0);
  const bits = p.subarray(4);
  const bn = n - 4;
  let bitPos = 0;
  const getBit = (): number => {
    if (bitPos >> 3 >= bn) return -1;
    const b = (bits[bitPos >> 3] >> (7 - (bitPos & 7))) & 1;
    ++bitPos;
    return b;
  };
  const getByte = (): number => {
    let v = 0;
    for (let i = 0; i < 8; ++i) {
      const b = getBit();
      if (b < 0) return -1;
      v = (v << 1) | b;
    }
    return v;
  };
  // node ids: 0..255 leaves (=byte value), 256..510 internal.
  const left = new Int32Array(511);
  const right = new Int32Array(511);
  let internalNext = 256;
  let fail = false;
  // build the tree recursively with a depth guard. a legal okumura tree
  // can be up to 255 levels deep, so the guard sits just above that.
  const readTree = (depth: number): number => {
    if (fail || depth > 256) {
      fail = true;
      return 0;
    }
    const bit = getBit();
    if (bit < 0) {
      fail = true;
      return 0;
    }
    if (bit === 1) {
      if (internalNext > 510) {
        fail = true;
        return 0;
      }
      const idx = internalNext++;
      left[idx] = readTree(depth + 1);
      right[idx] = readTree(depth + 1);
      return idx;
    }
    const val = getByte();
    if (val < 0) {
      fail = true;
      return 0;
    }
    return val; // leaf 0..255
  };
  const root = readTree(0);
  if (fail) return new Uint8Array(0);
  out.length = 0;
  for (let i = 0; i < decoded; ++i) {
    let node = root;
    let guard = 0;
    while (node >= 256 && guard++ < 256) {
      const bit = getBit();
      if (bit < 0) return Uint8Array.from(out); // ran out; return what we have
      node = bit ? right[node] : left[node];
    }
    out.push(node & 0xff);
  }
  return Uint8Array.from(out);
}

// ── the decoded event stream ─────────────────────────────────────────────
const EvType = {
  NoteOn: 0,
  NoteOff: 1,
  Program: 2,
  BankMsb: 3,
  BankLsb: 4,
  Volume: 5,
  Pan: 6,
  Expression: 7,
  PitchBend: 8,
  Modulation: 9,
  WaveOn: 10, // ATR trigger, a = wave number
} as const;
type EvType = (typeof EvType)[keyof typeof EvType];

interface Ev {
  sample: number;
  type: EvType;
  ch: number;
  a: number; // note / pc / cc-value / bend / wave number
  b: number; // velocity
}

/** one decoded score note, for display. times in milliseconds. */
export interface SmafNote {
  time: number; // start time (ms)
  note: number; // MIDI note number (octave shift applied)
  duration: number; // gate length (ms)
  velocity: number; // 0-127
  channel: number; // global channel index used by the engine
}

class Chan {
  bankMsb = 0;
  bankLsb = 0;
  program = 0;
  volume = 100.0 / 127.0;
  expression = 1.0;
  pan = 0.0; // -1..+1
  bend = 0.0; // in semitones
  octShift = 0; // handyphone octave-shift state (semitones)
  drum = false; // bank bit7 (hps) or rhythm channel
  rhythm = false; // MTR channel-status type 3 (rhythm channel)
  lastVel = 64;
}

interface PcmSample {
  pcm: Int16Array;
  fs: number;
}

class PcmVoice {
  pcm: Int16Array | null = null;
  len = 0;
  pos = 0.0;
  rate = 1.0;
  loopStart = 0;
  loopEnd = 0;
  loop = false;
  env = new FmEnvelope();
  pan = 0.0;
  vel = 1.0;
  gain = 1.0;
  channel = -1;
  keyNote = -1;
  active = false;

  tick(): number {
    if (!this.active || !this.pcm || this.len === 0) {
      this.active = false;
      return 0.0;
    }
    const end =
      this.loopEnd > 0 && this.loopEnd <= this.len ? this.loopEnd : this.len;
    if (this.pos >= end) {
      if (this.loop && this.loopEnd > this.loopStart)
        this.pos = this.loopStart + (this.pos - end);
      else {
        this.active = false;
        return 0.0;
      }
    }
    const i = Math.floor(this.pos);
    if (i >= this.len) {
      this.active = false;
      return 0.0;
    }
    const frac = this.pos - i;
    const s0 = this.pcm[i] * (1.0 / 32768.0);
    const s1 = this.pcm[i + 1 < this.len ? i + 1 : i] * (1.0 / 32768.0);
    const s = s0 + (s1 - s0) * frac;
    this.pos += this.rate;
    const e = this.env.advance();
    if (this.env.isFinished()) this.active = false;
    return s * e * this.gain * this.vel;
  }
}

const kPoolSize = 32;
const kPcmPool = 16;

// round-robin steal counters (the C++ uses function-local statics; one
// counter per steal site, kept module-level here).
let fmStealRr = 0;
let pcmStealRr = 0;
let waveStealRr = 0;

export class MaPlayer {
  private events: Ev[] = [];
  private nextEvent = 0;
  private voiceTable: ParsedVoice[] = [];
  private chans: Chan[] = [];
  private pool: FmVoice[] = [];
  private poolPan = new Float64Array(kPoolSize); // captured at note-on
  private poolKeyNote = new Int32Array(kPoolSize); // RAW note-on key, for note-off matching
  private waveBank: PcmSample[] = [];
  private pcmPool: PcmVoice[] = [];
  private rate = 48000;
  private sampleCursor = 0;
  private endSample = 0;
  // gentle output low-pass (2-pole), the MA "analog lite" character.
  private lp1L = 0;
  private lp1R = 0;
  private lp2L = 0;
  private lp2R = 0;
  private lpCoef = 0.0;
  // transparent output peak limiter (instant attack, ~150 ms release).
  private limEnv = 0.0;
  private limRelease = 0.9999;

  constructor() {
    for (let i = 0; i < 128; ++i) this.chans.push(new Chan());
    for (let i = 0; i < kPoolSize; ++i) this.pool.push(new FmVoice());
    for (let i = 0; i < kPcmPool; ++i) this.pcmPool.push(new PcmVoice());
    this.poolKeyNote.fill(-1);
  }

  /**
   * build the engine from a parsed file. returns false only if there is
   * nothing playable at all. sampleRate is the output/device rate.
   */
  init(file: SmafFile, sampleRate: number): boolean {
    this.rate = sampleRate ? Math.floor(sampleRate) : 48000;
    this.events = [];
    this.voiceTable = [];
    this.nextEvent = 0;
    this.sampleCursor = 0;
    this.endSample = 0;
    for (let i = 0; i < 128; ++i) this.chans[i] = new Chan();
    for (const v of this.pool) v.setSampleRate(this.rate);
    this.poolKeyNote.fill(-1);
    // ~10 kHz analog-lite output filter (two 1-pole stages).
    this.lpCoef = 1.0 - Math.exp((-2.0 * 3.14159265358979 * 10000.0) / this.rate);
    this.lp1L = this.lp1R = this.lp2L = this.lp2R = 0.0;
    this.limEnv = 0.0;
    this.limRelease = Math.exp(-1.0 / (0.15 * this.rate)); // ~150 ms

    this.collectVoices(file);
    this.buildWaveBank(file);
    for (const pv of this.pcmPool) pv.active = false;

    const play = file.playableScoreTracks();
    if (play.length === 0) return false;

    for (const idx of play) {
      const t = file.tracks[idx];
      // handyphone = 4 channels/track, mobile = 16. global channel base
      // keeps multi-track files from colliding.
      let base = t.formatType === 0x00 ? t.trackNumber * 4 : t.trackNumber * 16;
      if (base < 0 || base > 112) base = 0;
      this.decodeTrack(t, base);
    }

    // audio (ATR) tracks: the wave-trigger sequence that plays the sampled
    // drums/voices alongside the score. it reuses the handyphone grammar
    // with the note nibble as the wave number. an ATR often declares
    // timebase 0 (1 ms) while it is authored against the score's tick, so
    // inherit the first score track's timebase (same song, same clock).
    {
      let scoreTb = 0.0;
      if (play.length > 0)
        scoreTb = TrackChunk.timeBaseMs(file.tracks[play[0]].durationTimeBase);
      for (const t of file.tracks) {
        if (!t.isAudioTrack || t.sequenceData.length === 0 || t.waves.length === 0)
          continue;
        let tb = TrackChunk.timeBaseMs(t.durationTimeBase);
        if (t.durationTimeBase === 0 && scoreTb > 0.0) tb = scoreTb;
        this.decodeHandyPhone(t.sequenceData, 120, tb, tb, true);
      }
    }

    if (this.events.length === 0) return false;

    // setup-ramp hoist: many files stagger each channel's first
    // BankMsb/BankLsb/Program over the first couple of ticks WHILE the
    // first notes already play. hoist each channel's FIRST bank/program
    // assignment to t=0 when it lands inside the setup window, so the
    // opening notes bind the intended voice instead of the gm fallback.
    {
      const setupWin = Math.floor(this.rate / 20); // 50 ms
      const seen: boolean[][] = [];
      for (let i = 0; i < 128; ++i) seen.push([false, false, false]);
      for (const e of this.events) {
        const k =
          e.type === EvType.BankMsb
            ? 0
            : e.type === EvType.BankLsb
              ? 1
              : e.type === EvType.Program
                ? 2
                : -1;
        if (k < 0) continue;
        const s = seen[e.ch & 127];
        if (s[k]) continue;
        s[k] = true;
        if (e.sample <= setupWin) e.sample = 0;
      }
    }
    // controllers first at equal timestamps, so a same-tick bank/program
    // lands before the note-on that depends on it. (Array.sort is stable.)
    const isNote = (e: Ev): boolean =>
      e.type === EvType.NoteOn || e.type === EvType.NoteOff;
    this.events.sort((a, b) => {
      if (a.sample !== b.sample) return a.sample - b.sample;
      return (isNote(a) ? 1 : 0) - (isNote(b) ? 1 : 0);
    });

    // song end = last event + a short tail so releases ring out.
    this.endSample = this.events[this.events.length - 1].sample + this.rate; // +1 s tail
    const cap = kSafetySeconds * this.rate;
    if (this.endSample > cap) this.endSample = cap;
    return true;
  }

  /**
   * render interleaved stereo float into `out` (frames * 2 samples).
   * returns frames produced (< frames at end of song). safe to call after
   * the song ends (returns 0).
   */
  render(out: Float32Array, frames: number): number {
    let produced = 0;
    while (produced < frames) {
      // fire all events due at or before the current sample.
      while (
        this.nextEvent < this.events.length &&
        this.events[this.nextEvent].sample <= this.sampleCursor
      ) {
        this.fireEvent(this.events[this.nextEvent]);
        ++this.nextEvent;
      }
      if (
        this.nextEvent >= this.events.length &&
        this.sampleCursor >= this.endSample &&
        this.activeVoices() === 0
      )
        break; // song done + voices rung out

      let l = 0.0;
      let r = 0.0;
      // 0.32 mix headroom: a dense tune runs a dozen voices at once.
      const kMixGain = 0.32;
      for (let i = 0; i < kPoolSize; ++i) {
        if (!this.pool[i].active()) continue;
        const s = this.pool[i].tick();
        const pan = this.poolPan[i];
        l += s * kMixGain * (1.0 - pan);
        r += s * kMixGain * (1.0 + pan);
      }
      for (let i = 0; i < kPcmPool; ++i) {
        // sampled drum/pcm voices
        if (!this.pcmPool[i].active) continue;
        const s = this.pcmPool[i].tick();
        const pan = this.pcmPool[i].pan;
        l += s * kMixGain * (1.0 - pan);
        r += s * kMixGain * (1.0 + pan);
      }
      // 2-pole one-pole-cascade low-pass (the analog output filter's
      // warmth), then a transparent peak limiter.
      this.lp1L += this.lpCoef * (l - this.lp1L);
      this.lp2L += this.lpCoef * (this.lp1L - this.lp2L);
      this.lp1R += this.lpCoef * (r - this.lp1R);
      this.lp2R += this.lpCoef * (this.lp1R - this.lp2R);
      l = this.lp2L;
      r = this.lp2R;
      const peak = Math.max(Math.abs(l), Math.abs(r));
      this.limEnv = Math.max(peak, this.limEnv * this.limRelease); // instant attack
      if (this.limEnv > 0.92) {
        const g = 0.92 / this.limEnv;
        l *= g;
        r *= g;
      }
      out[produced * 2] = l;
      out[produced * 2 + 1] = r;
      ++produced;
      ++this.sampleCursor;
      if (this.sampleCursor > this.endSample + this.rate) break; // absolute backstop
    }
    return produced;
  }

  seekToStart(): void {
    this.nextEvent = 0;
    this.sampleCursor = 0;
    // the rhythm flag is init-time state (MTR channel status), not runtime
    // state; it must survive the channel reset or drums degrade after a seek.
    for (let i = 0; i < 128; ++i) {
      const rh = this.chans[i].rhythm;
      this.chans[i] = new Chan();
      this.chans[i].rhythm = rh;
    }
    for (let i = 0; i < kPoolSize; ++i) {
      this.pool[i] = new FmVoice();
      this.pool[i].setSampleRate(this.rate);
    }
    for (const pv of this.pcmPool) pv.active = false;
    this.poolKeyNote.fill(-1);
    this.lp1L = this.lp1R = this.lp2L = this.lp2R = 0.0;
    this.limEnv = 0.0;
  }

  totalSamples(): number {
    return this.endSample;
  }

  /**
   * decoded score notes for display (e.g. a piano roll). derived from the
   * event list built by init(): each NoteOn is paired with its matching
   * NoteOff (same channel + raw key, FIFO), and the per-channel
   * octave-shift state in effect at the note-on is applied, mirroring
   * what fireEvent() does at playback time. times are milliseconds.
   * returns [] when init() has not produced events.
   */
  getNotes(): SmafNote[] {
    const notes: SmafNote[] = [];
    const open = new Map<
      number,
      { sample: number; note: number; velocity: number; channel: number }[]
    >();
    const octShift = new Array<number>(128).fill(0);
    const toMs = (sample: number): number => (sample / this.rate) * 1000;
    for (const e of this.events) {
      if (e.type === EvType.Modulation && e.b === 1) {
        octShift[e.ch & 127] = e.a - 1000; // octave-shift marker
        continue;
      }
      const key = (e.ch << 8) | (e.a & 0xff);
      if (e.type === EvType.NoteOn) {
        let q = open.get(key);
        if (!q) {
          q = [];
          open.set(key, q);
        }
        q.push({
          sample: e.sample,
          note: e.a + octShift[e.ch & 127],
          velocity: e.b,
          channel: e.ch,
        });
      } else if (e.type === EvType.NoteOff) {
        const q = open.get(key);
        if (!q || q.length === 0) continue;
        const on = q.shift()!;
        notes.push({
          time: toMs(on.sample),
          note: on.note,
          duration: Math.max(0, toMs(e.sample - on.sample)),
          velocity: on.velocity,
          channel: on.channel,
        });
      }
    }
    // notes never closed by an explicit note-off ring out to the song end.
    for (const q of open.values())
      for (const on of q)
        notes.push({
          time: toMs(on.sample),
          note: on.note,
          duration: Math.max(0, toMs(this.endSample - on.sample)),
          velocity: on.velocity,
          channel: on.channel,
        });
    notes.sort((a, b) => a.time - b.time || a.note - b.note);
    return notes;
  }

  finished(): boolean {
    return this.sampleCursor >= this.endSample && this.activeVoices() === 0;
  }

  channelHint(): number {
    return 2;
  }

  // decode every Mwa/Awa wave once into the bank, keyed by wave number.
  // the yamaha adpcm payloads are LOW-nibble-first (the vavi-sound
  // decoder's little-endian bit order).
  private buildWaveBank(file: SmafFile): void {
    this.waveBank = [];
    for (const t of file.tracks) {
      for (const w of t.waves) {
        if (w.number < 0 || w.data.length === 0) continue;
        let pcm: Int16Array;
        if (w.adpcm) {
          const dec = new YamahaAdpcm();
          pcm = dec.decodeAll(w.data, /*highNibbleFirst=*/ false);
        } else if (w.bitsPerSample === 16) {
          const nS = Math.floor(w.data.length / 2);
          pcm = new Int16Array(nS);
          for (let i = 0; i < nS; ++i) {
            let v = (w.data[2 * i] << 8) | w.data[2 * i + 1];
            if (v >= 32768) v -= 65536;
            pcm[i] = v;
          }
        } else {
          // 8-bit
          pcm = new Int16Array(w.data.length);
          for (let i = 0; i < w.data.length; ++i) pcm[i] = (w.data[i] - 128) << 8;
        }
        this.waveBank[w.number] = {
          pcm,
          fs: w.samplingRate ? w.samplingRate : 8000,
        };
      }
    }
  }

  private collectVoices(file: SmafFile): void {
    for (const t of file.tracks) {
      const mobile = t.formatType !== 0x00;
      if (t.setupData.length > 0) this.addExclusivesFrom(t.setupData, mobile);
    }
  }

  // walk a setup-data blob and pull every yamaha voice exclusive out of it.
  // hps setup: {FF F0 len payload}* ; mobile setup: {F0 len payload}* ; we
  // accept an optional leading FF either way and both length encodings.
  private addExclusivesFrom(buf: Uint8Array, mobile: boolean): void {
    const c = new Cursor(buf, buf.length);
    while (c.pos < c.end) {
      if (c.peek() === 0xff) {
        ++c.pos;
        if (c.pos >= c.end) break;
      }
      if (c.peek() !== 0xf0) {
        ++c.pos;
        continue;
      }
      ++c.pos; // consume F0
      if (c.pos >= c.end) break;
      const len = mobile ? readVlq(c) : readVarHps(c);
      if (len === 0 || len > c.end - c.pos) break;
      let plen = len;
      if (plen && buf[c.pos + plen - 1] === 0xf7) --plen;
      const v = parseVoiceExclusive(buf.subarray(c.pos, c.pos + plen), plen);
      if (v.valid || v.isPcm) this.voiceTable.push(v);
      c.pos += len;
    }
  }

  private decodeTrack(t: TrackChunk, base: number): void {
    const tbD = TrackChunk.timeBaseMs(t.durationTimeBase);
    const tbG = TrackChunk.timeBaseMs(t.gateTimeBase);
    // MTR channel status: per-channel 2-bit type field (0 no-care /
    // 1 melody / 2 no-melody / 3 RHYTHM). handyphone packs 4 nibbles into
    // 2 bytes (high nibble first), mobile carries one byte per channel. a
    // rhythm channel's unmatched notes must fall back to a percussion
    // patch, never to a melodic gm voice.
    if (t.formatType === 0x00) {
      for (let i = 0; i < 4 && Math.floor(i / 2) < t.channelStatus.length; ++i) {
        const nib =
          i % 2 === 0
            ? t.channelStatus[Math.floor(i / 2)] >> 4
            : t.channelStatus[Math.floor(i / 2)] & 0x0f;
        this.chans[(base + i) & 127].rhythm = (nib & 0x03) === 3;
      }
    } else {
      for (let i = 0; i < t.channelStatus.length && i < 32; ++i)
        this.chans[(base + i) & 127].rhythm = (t.channelStatus[i] & 0x03) === 3;
    }
    if (t.formatType === 0x00) {
      this.decodeHandyPhone(t.sequenceData, base, tbD, tbG);
    } else if (t.formatType === 0x03) {
      this.decodeMobile3(t.sequenceData, base, tbD, tbG);
    } else if (t.formatType === 0x01) {
      // huffman-compressed mobile body.
      const inflated = smafHuffmanInflate(
        t.sequenceData,
        t.sequenceData.length,
      );
      if (inflated.length > 0) this.decodeMobile(inflated, base, tbD, tbG);
    } else {
      this.decodeMobile(t.sequenceData, base, tbD, tbG);
    }
  }

  // ── handyphone standard event stream ──────────────────────────────────
  private decodeHandyPhone(
    data: Uint8Array,
    base: number,
    tbDms: number,
    tbGms: number,
    atrWaveMode = false,
  ): void {
    const c = new Cursor(data, data.length);
    let curMs = 0.0;
    const msToSample = (ms: number): number => Math.floor((ms * this.rate) / 1000.0);
    let guard = 0;
    while (c.pos < c.end && guard++ < 2000000 && this.events.length < kMaxEvents) {
      const dur = readVarHps(c);
      curMs += dur * tbDms;
      if (c.pos >= c.end) break;
      const e1 = c.next();
      if (e1 === 0xff) {
        if (c.pos >= c.end) break;
        const e2 = c.next();
        if (e2 === 0x00) continue; // NOP
        if (e2 === 0xf0) {
          // exclusive (voice)
          const len = readVarHps(c);
          if (len > c.end - c.pos) break;
          let plen = len;
          if (plen && data[c.pos + plen - 1] === 0xf7) --plen;
          const v = parseVoiceExclusive(data.subarray(c.pos, c.pos + plen), plen);
          if (v.valid || v.isPcm) this.voiceTable.push(v);
          c.pos += len;
          continue;
        }
        // 0x2F/0x51/0x58 style meta: read a length byte + skip.
        if (c.pos >= c.end) break;
        const l = c.next();
        c.pos += l;
        if (c.pos > c.end) c.pos = c.end;
        continue;
      }
      if (e1 === 0x00) {
        if (c.pos >= c.end) break;
        const e2 = c.next();
        if (e2 === 0x00) {
          // extended / EOS
          if (c.pos >= c.end) break;
          const e3 = c.next();
          if (e3 === 0x00) break; // End Of Sequence
          continue;
        }
        const ch = base + ((e2 >> 6) & 3);
        const cls = (e2 >> 4) & 3;
        const dataB = e2 & 0x0f;
        const s = msToSample(curMs);
        if (cls === 3) {
          // long event: value byte
          if (c.pos >= c.end) break;
          const v = c.next();
          switch (dataB) {
            case 0x0:
              this.events.push({ sample: s, type: EvType.Program, ch, a: v & 0x7f, b: 0 });
              break;
            case 0x1: // bank select (raw; bit7 = drum)
              this.events.push({ sample: s, type: EvType.BankLsb, ch, a: v, b: 0 });
              break;
            case 0x2: {
              // octave shift
              let semis = 0;
              if (v >= 0x81 && v <= 0x84) semis = -12 * (v - 0x80);
              else if (v >= 0x01 && v <= 0x04) semis = 12 * v;
              this.events.push({
                sample: s,
                type: EvType.Modulation,
                ch,
                a: 1000 + semis,
                b: 1, // octave marker
              });
            } break;
            case 0x4:
              this.events.push({
                sample: s,
                type: EvType.PitchBend,
                ch,
                a: (v - 64) * 128,
                b: 0,
              });
              break;
            case 0x7:
              this.events.push({ sample: s, type: EvType.Volume, ch, a: v & 0x7f, b: 0 });
              break;
            case 0xa:
              this.events.push({ sample: s, type: EvType.Pan, ch, a: v & 0x7f, b: 0 });
              break;
            case 0xb:
              this.events.push({ sample: s, type: EvType.Expression, ch, a: v & 0x7f, b: 0 });
              break;
            default:
              break; // consume + ignore
          }
        } else if (cls === 0) {
          // expression SHORT: value = data<=1 ? 0 : data*8+15 (spec table).
          let v = dataB <= 1 ? 0 : dataB * 8 + 15;
          if (v > 0x7f) v = 0x7f;
          this.events.push({ sample: s, type: EvType.Expression, ch, a: v, b: 0 });
        } else if (cls === 1) {
          // pitch-bend SHORT: msb = data*8, centre at data==8.
          const v14 = (dataB * 8) << 7;
          this.events.push({
            sample: s,
            type: EvType.PitchBend,
            ch,
            a: v14 - 8192,
            b: 0,
          });
        } else {
          // cls == 2: modulation SHORT, spec table index 1..14.
          const modTab = [
            0, 0x00, 0x08, 0x10, 0x18, 0x20, 0x28, 0x30, 0x38, 0x40, 0x48, 0x50,
            0x60, 0x70, 0x7f, 0x7f,
          ];
          this.events.push({
            sample: s,
            type: EvType.Modulation,
            ch,
            a: modTab[dataB & 15],
            b: 0,
          });
        }
        continue;
      }
      // note: e1 = cc oo nnnn
      const ch = base + ((e1 >> 6) & 3);
      const octave = (e1 >> 4) & 3;
      const note = e1 & 0x0f;
      const gate = readVarHps(c);
      if (gate === 0) continue; // spec: skip zero-gate
      if (atrWaveMode) {
        // ATR sequence: the note nibble IS the wave number; the wave plays
        // one-shot at native rate, so only the trigger matters.
        this.events.push({
          sample: msToSample(curMs),
          type: EvType.WaveOn,
          ch,
          a: note,
          b: 127,
        });
        continue;
      }
      // (oct 0, note 0) = MIDI 36, per vavi-sound MidiContext.retrievePitch
      // ("pitch += 36"); files then place themselves with the score's own
      // octave-shift event (+-1..4 octaves).
      const midi = note + octave * 12 + 36;
      const on = msToSample(curMs);
      const off = on + msToSample(gate * tbGms);
      this.events.push({ sample: on, type: EvType.NoteOn, ch, a: midi, b: 127 });
      this.events.push({ sample: off, type: EvType.NoteOff, ch, a: midi, b: 0 });
    }
  }

  // ── mobile standard event stream ──────────────────────────────────────
  private decodeMobile(
    data: Uint8Array,
    base: number,
    tbDms: number,
    tbGms: number,
  ): void {
    const c = new Cursor(data, data.length);
    let curMs = 0.0;
    const msToSample = (ms: number): number => Math.floor((ms * this.rate) / 1000.0);
    // per-channel running velocity: a 0x9n note SETS it, later 0x8n notes
    // REUSE it (spec behaviour; initial value 64).
    const runVel = new Uint8Array(16).fill(64);
    let guard = 0;
    while (c.pos < c.end && guard++ < 4000000 && this.events.length < kMaxEvents) {
      const dur = readVlq(c);
      curMs += dur * tbDms;
      if (c.pos >= c.end) break;
      const s = c.next();
      if (s < 0x80) continue; // stray data byte
      const ch = base + (s & 0x0f);
      const at = msToSample(curMs);
      switch (s & 0xf0) {
        case 0x80:
        case 0x90: {
          // note off-vel / on-vel
          if (c.pos >= c.end) break;
          const note = c.next();
          let vel: number;
          if ((s & 0xf0) === 0x90) {
            if (c.pos >= c.end) break;
            vel = c.next();
            runVel[s & 0x0f] = vel & 0x7f; // remember
          } else {
            vel = runVel[s & 0x0f]; // reuse remembered
          }
          const gate = readVlq(c);
          if (gate === 0) break;
          const off = at + msToSample(gate * tbGms);
          this.events.push({ sample: at, type: EvType.NoteOn, ch, a: note & 0x7f, b: vel & 0x7f });
          this.events.push({ sample: off, type: EvType.NoteOff, ch, a: note & 0x7f, b: 0 });
        } break;
        case 0xa0:
          c.pos += Math.min(2, c.end - c.pos);
          break; // reserved
        case 0xb0: {
          // control change
          if (c.pos + 1 >= c.end) {
            c.pos = c.end;
            break;
          }
          const cc = c.next();
          const val = c.next();
          switch (cc) {
            case 0x00:
              this.events.push({ sample: at, type: EvType.BankMsb, ch, a: val, b: 0 });
              break;
            case 0x20:
              this.events.push({ sample: at, type: EvType.BankLsb, ch, a: val, b: 0 });
              break;
            case 0x07:
              this.events.push({ sample: at, type: EvType.Volume, ch, a: val, b: 0 });
              break;
            case 0x0a:
              this.events.push({ sample: at, type: EvType.Pan, ch, a: val, b: 0 });
              break;
            case 0x0b:
              this.events.push({ sample: at, type: EvType.Expression, ch, a: val, b: 0 });
              break;
            case 0x01:
              this.events.push({ sample: at, type: EvType.Modulation, ch, a: val, b: 0 });
              break;
            default:
              break;
          }
        } break;
        case 0xc0: {
          if (c.pos >= c.end) break;
          const pc = c.next();
          this.events.push({ sample: at, type: EvType.Program, ch, a: pc & 0x7f, b: 0 });
        } break;
        case 0xd0:
          if (c.pos < c.end) ++c.pos;
          break; // reserved
        case 0xe0: {
          // pitch bend lsb,msb
          if (c.pos + 1 >= c.end) {
            c.pos = c.end;
            break;
          }
          const lsb = c.next();
          const msb = c.next();
          const v14 = ((msb & 0x7f) << 7) | (lsb & 0x7f);
          this.events.push({ sample: at, type: EvType.PitchBend, ch, a: v14 - 8192, b: 0 });
        } break;
        case 0xf0: {
          if (s === 0xf0) {
            // exclusive
            const len = readVlq(c);
            if (len > c.end - c.pos) {
              c.pos = c.end;
              break;
            }
            let plen = len;
            if (plen && data[c.pos + plen - 1] === 0xf7) --plen;
            const v = parseVoiceExclusive(data.subarray(c.pos, c.pos + plen), plen);
            if (v.valid || v.isPcm) this.voiceTable.push(v);
            c.pos += len;
          } else if (s === 0xff) {
            // meta
            if (c.pos >= c.end) break;
            const m = c.next();
            if (m === 0x00) break; // NOP
            if (m === 0x2f) {
              c.pos = c.end; // EOS
            } else if (c.pos < c.end) {
              const l = c.next();
              c.pos += Math.min(l, c.end - c.pos); // clamp, never past end
            }
          }
        } break;
        default:
          break;
      }
    }
  }

  // ── mobile standard, 32-channel variant (format 0x03, MA-5/MA-7 era) ──
  // differences from decodeMobile (verified against Mindbinding.mmf, a
  // real CryptonFM2006 file, and cross-checked with ma5play_js
  // web/mmf.js):
  //   * status bytes are stored WITHOUT bit 7: the event kind lives in
  //     the high nibble of a 0x00-0x7F byte (0x1n = note-on, 0x3n = CC,
  //     ...). OR-ing 0x80 maps them onto the mobile status space.
  //   * duration and gate use the handyphone 1/2-byte variable form,
  //     not the midi VLQ form.
  private decodeMobile3(
    data: Uint8Array,
    base: number,
    tbDms: number,
    tbGms: number,
  ): void {
    const c = new Cursor(data, data.length);
    let curMs = 0.0;
    const msToSample = (ms: number): number => Math.floor((ms * this.rate) / 1000.0);
    const runVel = new Uint8Array(32).fill(64);
    let guard = 0;
    while (c.pos < c.end && guard++ < 4000000 && this.events.length < kMaxEvents) {
      if (
        c.end - c.pos === 4 &&
        data[c.pos] === 0 &&
        data[c.pos + 1] === 0 &&
        data[c.pos + 2] === 0 &&
        data[c.pos + 3] === 0
      )
        break; // EOS
      const dur = readVarHps(c);
      curMs += dur * tbDms;
      if (c.pos >= c.end) break;
      const s = c.next() | 0x80;
      const ch = base + (s & 0x0f);
      const at = msToSample(curMs);
      switch (s & 0xf0) {
        case 0x80:
        case 0x90: {
          if (c.pos >= c.end) break;
          const note = c.next();
          let vel: number;
          if ((s & 0xf0) === 0x90) {
            if (c.pos >= c.end) break;
            vel = c.next();
            runVel[s & 0x1f] = vel & 0x7f;
          } else {
            vel = runVel[s & 0x1f];
          }
          const gate = readVarHps(c);
          if (gate === 0) break;
          const off = at + msToSample(gate * tbGms);
          this.events.push({ sample: at, type: EvType.NoteOn, ch, a: note & 0x7f, b: vel & 0x7f });
          this.events.push({ sample: off, type: EvType.NoteOff, ch, a: note & 0x7f, b: 0 });
        } break;
        case 0xa0:
          c.pos += Math.min(2, c.end - c.pos);
          break;
        case 0xb0: {
          if (c.pos + 1 >= c.end) {
            c.pos = c.end;
            break;
          }
          const cc = c.next();
          const val = c.next();
          switch (cc) {
            case 0x00:
              this.events.push({ sample: at, type: EvType.BankMsb, ch, a: val, b: 0 });
              break;
            case 0x20:
              this.events.push({ sample: at, type: EvType.BankLsb, ch, a: val, b: 0 });
              break;
            case 0x07:
              this.events.push({ sample: at, type: EvType.Volume, ch, a: val, b: 0 });
              break;
            case 0x0a:
              this.events.push({ sample: at, type: EvType.Pan, ch, a: val, b: 0 });
              break;
            case 0x0b:
              this.events.push({ sample: at, type: EvType.Expression, ch, a: val, b: 0 });
              break;
            case 0x01:
              this.events.push({ sample: at, type: EvType.Modulation, ch, a: val, b: 0 });
              break;
            default:
              break;
          }
        } break;
        case 0xc0: {
          if (c.pos >= c.end) break;
          const pc = c.next();
          this.events.push({ sample: at, type: EvType.Program, ch, a: pc & 0x7f, b: 0 });
        } break;
        case 0xd0:
          if (c.pos < c.end) ++c.pos;
          break;
        case 0xe0: {
          if (c.pos + 1 >= c.end) {
            c.pos = c.end;
            break;
          }
          const lsb = c.next();
          const msb = c.next();
          const v14 = ((msb & 0x7f) << 7) | (lsb & 0x7f);
          this.events.push({ sample: at, type: EvType.PitchBend, ch, a: v14 - 8192, b: 0 });
        } break;
        case 0xf0: {
          if (s === 0xf0) {
            const len = readVlq(c);
            if (len > c.end - c.pos) {
              c.pos = c.end;
              break;
            }
            let plen = len;
            if (plen && data[c.pos + plen - 1] === 0xf7) --plen;
            const v = parseVoiceExclusive(data.subarray(c.pos, c.pos + plen), plen);
            if (v.valid || v.isPcm) this.voiceTable.push(v);
            c.pos += len;
          } else if (s === 0xff) {
            if (c.pos >= c.end) break;
            const m = c.next();
            if (m === 0x2f) {
              c.pos = c.end;
            } else if (m !== 0x00 && c.pos < c.end) {
              const l = c.next();
              c.pos += Math.min(l, c.end - c.pos);
            }
          }
        } break;
        default:
          break;
      }
    }
  }

  // ── voice resolution ──────────────────────────────────────────────────
  // resolve a channel's current patch (voice table hit or gm fallback).
  private patchFor(
    ch: number,
    note: number,
  ): { patch: FmVoicePatch; isPcm: boolean } {
    const c = this.chans[ch & 127];
    // drum voices bind on (bank, pc, drumNote==note); melody on (bank, pc).
    let melodyHit: ParsedVoice | null = null;
    for (const v of this.voiceTable) {
      if (
        v.key.bankMSB === c.bankMsb &&
        v.key.bankLSB === c.bankLsb &&
        v.key.pc === c.program
      ) {
        if (v.key.drumNote !== 0) {
          if (v.key.drumNote === note) return { patch: v.patch, isPcm: v.isPcm };
        } else {
          melodyHit = v;
        }
      }
    }
    if (melodyHit) return { patch: melodyHit.patch, isPcm: melodyHit.isPcm };
    return { patch: FmVoicePatch.gmApprox(c.program), isPcm: false };
  }

  // the matched voice for a channel + note, or null when only the gm
  // fallback applies. drum voices bind on (bank, pc, drumNote==note);
  // melody on (bank, pc).
  private resolveVoice(ch: number, note: number): ParsedVoice | null {
    const c = this.chans[ch & 127];
    let melodyHit: ParsedVoice | null = null;
    for (const v of this.voiceTable) {
      if (
        v.key.bankMSB === c.bankMsb &&
        v.key.bankLSB === c.bankLsb &&
        v.key.pc === c.program
      ) {
        if (v.key.drumNote !== 0) {
          if (v.key.drumNote === note) return v;
        } else if (!melodyHit) melodyHit = v;
      }
    }
    return melodyHit;
  }

  // start a sampled (pcm) note on a free pcm slot. drums play at native
  // rate, melodic pcm is pitched from a fixed root note.
  private startPcm(
    ch: number,
    rawNote: number,
    soundingNote: number,
    v: ParsedVoice,
    c: Chan,
  ): void {
    // bind the wave: prefer the voice's WaveID, else the shortest
    // non-empty wave so a kit with a mis-indexed id still makes a sound
    // rather than silence (and never fires a song-length melodic sample).
    let ws: PcmSample | null = null;
    const wid = v.pcm.waveId;
    if (wid >= 0 && wid < this.waveBank.length && this.waveBank[wid]?.pcm.length)
      ws = this.waveBank[wid];
    if (!ws)
      for (const w of this.waveBank)
        if (w && w.pcm.length > 0 && (!ws || w.pcm.length < ws.pcm.length)) ws = w;
    if (!ws) return;

    let slot = -1;
    for (let i = 0; i < kPcmPool; ++i)
      if (!this.pcmPool[i].active) {
        slot = i;
        break;
      }
    if (slot < 0) slot = pcmStealRr++ % kPcmPool; // steal: round-robin
    const pv = this.pcmPool[slot];
    pv.pcm = ws.pcm;
    pv.len = ws.pcm.length;
    const isDrum = v.key.drumNote !== 0;
    const base = ws.fs / this.rate;
    const semis = isDrum ? 0.0 : soundingNote - 60; // root C4
    pv.rate = base * Math.pow(2.0, semis / 12.0);
    pv.pos = 0.0;
    // LP/EP are sample indices into the decoded stream; clamp to the wave.
    pv.loopEnd = v.pcm.endPt > 0 && v.pcm.endPt <= pv.len ? v.pcm.endPt : pv.len;
    pv.loopStart = v.pcm.loopPt < pv.loopEnd ? v.pcm.loopPt : 0;
    pv.loop = v.pcm.loop && !isDrum; // drums are one-shot
    pv.env.configure(v.pcm.env, this.rate);
    pv.env.keyOn();
    pv.gain = Math.pow(10.0, (-0.75 * v.pcm.env.tl) / 20.0);
    pv.vel = c.volume * c.expression;
    pv.pan = c.pan !== 0.0 ? c.pan : 0.0;
    pv.channel = ch;
    pv.keyNote = rawNote;
    pv.active = true;
  }

  private noteToFreq(midiNote: number): number {
    return 440.0 * Math.pow(2.0, (midiNote - 69.0) / 12.0);
  }

  private activeVoices(): number {
    let n = 0;
    for (const v of this.pool) if (v.active()) ++n;
    for (const v of this.pcmPool) if (v.active) ++n;
    return n;
  }

  private fireEvent(e: Ev): void {
    const c = this.chans[e.ch & 127];
    switch (e.type) {
      case EvType.Program:
        c.program = e.a;
        break;
      case EvType.BankMsb:
        c.bankMsb = e.a;
        break;
      case EvType.BankLsb:
        c.bankLsb = e.a & 0x7f; // 7-bit bank
        c.drum = (e.a & 0x80) !== 0; // bit7 = drum bank
        break;
      case EvType.Volume: {
        c.volume = (e.a & 0x7f) / 127.0;
        for (let i = 0; i < kPoolSize; ++i)
          if (this.pool[i].active() && this.pool[i].channel === e.ch)
            this.pool[i].setVolume(c.volume * c.expression);
      } break;
      case EvType.Expression: {
        c.expression = (e.a & 0x7f) / 127.0;
        for (let i = 0; i < kPoolSize; ++i)
          if (this.pool[i].active() && this.pool[i].channel === e.ch)
            this.pool[i].setVolume(c.volume * c.expression);
      } break;
      case EvType.Pan:
        c.pan = ((e.a & 0x7f) - 64) / 64.0;
        break;
      case EvType.Modulation:
        if (e.b === 1) c.octShift = e.a - 1000; // octave-shift marker
        break;
      case EvType.PitchBend: {
        c.bend = (e.a / 8192.0) * 2.0; // +-2 semitones default range
        for (let i = 0; i < kPoolSize; ++i)
          if (this.pool[i].active() && this.pool[i].channel === e.ch)
            this.pool[i].setPitch(
              this.noteToFreq(this.pool[i].note) * Math.pow(2.0, c.bend / 12.0),
            );
      } break;
      case EvType.NoteOff: {
        // match against the RAW note-on key, NOT the sounding
        // (transposed) pitch: octave-shift + basic-octave transpose mean
        // the voice's note != e.a, so matching the sounding pitch would
        // never find the voice and the note would drone.
        for (let i = 0; i < kPoolSize; ++i)
          if (
            this.pool[i].active() &&
            this.pool[i].channel === e.ch &&
            this.poolKeyNote[i] === e.a
          ) {
            this.pool[i].noteOff();
            break;
          }
        for (let i = 0; i < kPcmPool; ++i)
          // release a held pcm note
          if (
            this.pcmPool[i].active &&
            this.pcmPool[i].channel === e.ch &&
            this.pcmPool[i].keyNote === e.a
          )
            this.pcmPool[i].env.keyOff();
      } break;
      case EvType.WaveOn: {
        // ATR wave trigger: play wave e.a one-shot at its native rate, no
        // envelope shaping (the sample IS the sound, it ends on its own).
        const wid = e.a;
        if (wid < 0 || wid >= this.waveBank.length || !this.waveBank[wid]?.pcm.length)
          break;
        const ws = this.waveBank[wid];
        let slot = -1;
        for (let i = 0; i < kPcmPool; ++i)
          if (!this.pcmPool[i].active) {
            slot = i;
            break;
          }
        if (slot < 0) slot = waveStealRr++ % kPcmPool;
        const pv = this.pcmPool[slot];
        pv.pcm = ws.pcm;
        pv.len = ws.pcm.length;
        pv.rate = ws.fs / this.rate;
        pv.pos = 0.0;
        pv.loopStart = 0;
        pv.loopEnd = pv.len;
        pv.loop = false;
        const flat: FmOpPatch = createFmOpPatch(); // full-open sustaining envelope
        flat.ar = 15;
        flat.sl = 0;
        flat.sr = 0;
        flat.egType = true;
        pv.env.configure(flat, this.rate);
        pv.env.keyOn();
        pv.gain = 1.0;
        pv.vel = 1.0;
        pv.pan = 0.0;
        pv.channel = e.ch;
        pv.keyNote = -1;
        pv.active = true;
      } break;
      case EvType.NoteOn: {
        const soundingNote = e.a + c.octShift;
        const rv = this.resolveVoice(e.ch, e.a);
        if (rv && rv.isPcm) {
          // sampled (drum / pcm) voice
          if (rv.valid) this.startPcm(e.ch, e.a, soundingNote, rv, c);
          break;
        }
        // a rhythm-channel note with no bound voice gets a percussion
        // hit, never a melodic gm patch (the "drums play piano" class).
        const patch = rv
          ? rv.patch
          : c.rhythm || c.drum
            ? FmVoicePatch.drumApprox(e.a)
            : FmVoicePatch.gmApprox(c.program);
        let slot = -1;
        for (let i = 0; i < kPoolSize; ++i)
          if (!this.pool[i].active()) {
            slot = i;
            break;
          }
        if (slot < 0) slot = fmStealRr++ % kPoolSize; // steal: round-robin
        const midi = soundingNote + patch.noteShift;
        const freq = this.noteToFreq(midi) * Math.pow(2.0, c.bend / 12.0);
        this.pool[slot].channel = e.ch;
        this.pool[slot].note = midi; // sounding pitch (for bend)
        this.poolKeyNote[slot] = e.a; // raw key (for note-off)
        this.pool[slot].setVolume(c.volume * c.expression);
        // gm-style squared velocity curve.
        const vel01 = (e.b ? e.b : 100) / 127.0;
        this.pool[slot].noteOn(patch, freq, vel01 * vel01);
        this.poolPan[slot] = c.pan !== 0.0 ? c.pan : patch.panDefault;
      } break;
    }
  }
}
