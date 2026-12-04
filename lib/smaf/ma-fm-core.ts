/*
 * SPDX-License-Identifier: Apache-2.0
 * Copyright (c) Akustikrausch — yamaha-smaf-player
 *
 * TypeScript port of src/ma_fm_core.h and src/ma_fm_core.cpp from
 * yamaha-smaf-player (https://github.com/akustikrausch/yamaha-smaf-player),
 * Apache License 2.0. See NOTICE.md in this directory.
 */

/**
 * ma-fm-core.ts -- the fm voice engine of the yamaha MA-series ringtone chips.
 * ----------------------------------------------------------------------------
 * the MA-3/MA-5 sound source is a close cousin of the classic OPL/OPN yamaha
 * fm line: sine-family operators, an exponential envelope generator, 2-op and
 * 4-op voices with a small set of connection algorithms. this file is the pure
 * dsp: phase generator + envelope generator + operator + voice. no
 * ringtone-format knowledge lives here, so it unit-tests as "give me a patch
 * + a note, hand me samples".
 *
 * ROM-FREE BY DESIGN. the chips also had a small gm sample rom for the
 * "voices" a ringtone could reference by program number. that rom is not
 * public and we do not ship it. instead a compact built-in fm patch set
 * approximates the gm map, so a file that asks for "program 0" gets a
 * plausible piano-ish fm voice rather than silence.
 */

const kTwoPi = 6.283185307179586;

// total-level (attenuation) -> linear gain. the chip steps 0.75 dB per tl unit,
// 63 units ~= -48 dB ~= silence. classic OPL scale.
function tlToGain(tl: number): number {
  if (tl >= 63) return 0.0;
  return Math.pow(10.0, (-0.75 * tl) / 20.0);
}

// a chip "rate" (0..15) mapped to a per-sample linear step for the envelope.
// higher rate = faster. rate 0 = effectively frozen, 15 = near-instant. the
// curve is tuned by ear against real ringtones: fast attacks, musical decays.
function rateToStep(rate: number, sampleRate: number, attack: boolean): number {
  if (rate === 0) {
    // rate 0: an attack completes instantly (the caller floors it), but a
    // decay/sustain/release with a zero step would freeze the level and the
    // voice would never reach Idle (a stuck drone). floor the non-attack
    // step to a slow ~20 s glide so every voice eventually retires.
    return attack ? 0.0 : 1.0 / (sampleRate * 20.0);
  }
  // time constant in seconds for the fastest (15) vs slowest (1) rate.
  // attacks are quicker than decays on this family.
  const fast = attack ? 0.0008 : 0.004; // rate 15
  const slow = attack ? 0.35 : 4.0; // rate 1
  const t = slow * Math.pow(fast / slow, (rate - 1.0) / 14.0);
  const samples = Math.max(1.0, t * sampleRate);
  return 1.0 / samples;
}

/**
 * One operator's patch. Values are in the chip's own units (0..15 rates,
 * 0..63 tl, ...) so the sequencer can drop register bytes straight in.
 */
export interface FmOpPatch {
  multi: number; // frequency multiple (0..15; 0 = x0.5)
  tl: number; // total level / attenuation (0..63, 0 = loudest)
  ar: number; // attack rate  (0..15)
  dr: number; // decay rate   (0..15)
  sr: number; // sustain rate (0..15)  (aka second decay)
  rr: number; // release rate (0..15)
  sl: number; // sustain level(0..15)
  ksl: number; // key-scale level (0..3)
  ksr: number; // key-scale rate  (0..1)
  wave: number; // waveform select (0..31; the YMF825/OPL wave set)
  dt: number; // detune (0..7)
  fb: number; // per-operator self-feedback (0..7)
  am: boolean; // amplitude modulation (tremolo) enable
  vib: boolean; // vibrato enable
  egType: boolean; // true = sustaining (hold at SL), false = percussive
  dvb: number; // vibrato depth (0..3)
  dam: number; // tremolo depth (0..3)
  xof: boolean; // ignore key-off (drums ring out fully)
}

/** Create an FmOpPatch with the C++ struct's default member values. */
export function createFmOpPatch(init?: Partial<FmOpPatch>): FmOpPatch {
  return {
    multi: 1,
    tl: 0,
    ar: 15,
    dr: 0,
    sr: 0,
    rr: 7,
    sl: 0,
    ksl: 0,
    ksr: 0,
    wave: 0,
    dt: 0,
    fb: 0,
    am: false,
    vib: false,
    egType: true,
    dvb: 0,
    dam: 0,
    xof: false,
    ...init,
  };
}

/** A voice patch: 2-op or 4-op, one connection algorithm. */
export class FmVoicePatch {
  fourOp = false; // false = 2-op, true = 4-op
  algorithm = 0; // connection algo (0..1 for 2-op, 0..7 4-op)
  feedback = 0; // op1 self-feedback (0..7)
  noteShift = 0; // basic-octave transpose in semitones (BO)
  panDefault = 0.0; // patch panpot default, -1..+1 (0 = centre)
  lfo = 0; // voice LFO rate select (0..3)
  ops: [FmOpPatch, FmOpPatch, FmOpPatch, FmOpPatch] = [
    createFmOpPatch(),
    createFmOpPatch(),
    createFmOpPatch(),
    createFmOpPatch(),
  ]; // op[0..1] used for 2-op, all four for 4-op

  clone(): FmVoicePatch {
    const v = new FmVoicePatch();
    v.fourOp = this.fourOp;
    v.algorithm = this.algorithm;
    v.feedback = this.feedback;
    v.noteShift = this.noteShift;
    v.panDefault = this.panDefault;
    v.lfo = this.lfo;
    v.ops = [
      { ...this.ops[0] },
      { ...this.ops[1] },
      { ...this.ops[2] },
      { ...this.ops[3] },
    ] as [FmOpPatch, FmOpPatch, FmOpPatch, FmOpPatch];
    return v;
  }

  /** a simple, safe default patch: single carrier sine, medium decay. */
  static defaultPatch(): FmVoicePatch {
    const v = new FmVoicePatch();
    v.fourOp = false;
    v.algorithm = 0; // op0 modulates op1 (carrier)
    v.feedback = 0;
    // op0 modulator: bright-ish ratio 2, quick decay
    v.ops[0] = createFmOpPatch({
      multi: 2,
      tl: 20,
      ar: 15,
      dr: 6,
      sr: 2,
      rr: 7,
      sl: 4,
      ksl: 0,
      ksr: 0,
      wave: 0,
      dt: 0,
      fb: 0,
      am: false,
      vib: false,
      egType: true,
    });
    // op1 carrier: full level, sustaining
    v.ops[1] = createFmOpPatch({
      multi: 1,
      tl: 0,
      ar: 15,
      dr: 4,
      sr: 1,
      rr: 7,
      sl: 2,
      ksl: 0,
      ksr: 0,
      wave: 0,
      dt: 0,
      fb: 0,
      am: false,
      vib: false,
      egType: true,
    });
    return v;
  }

  private static gmBank: FmVoicePatch[] | null = null;
  private static drumKit: FmVoicePatch[] | null = null;

  /** the built-in gm-approximation bank, indexed 0..127 by program number. */
  static gmApprox(program: number): FmVoicePatch {
    if (!FmVoicePatch.gmBank) {
      // a small, deterministic, rom-free approximation of the gm map. we key
      // a handful of timbral families off the gm program ranges and reuse a
      // base patch with tweaked modulator ratio / decay.
      const b: FmVoicePatch[] = [];
      for (let i = 0; i < 128; ++i) {
        const v = FmVoicePatch.defaultPatch();
        const fam = Math.floor(i / 8); // 16 gm families
        switch (fam) {
          case 0:
            v.ops[0].multi = 1;
            v.ops[0].dr = 7;
            break; // pianos
          case 1:
            v.ops[0].multi = 2;
            v.ops[0].tl = 14;
            break; // chromatic perc
          case 2:
            v.ops[0].multi = 1;
            v.ops[1].sr = 0;
            v.ops[0].dr = 2;
            break; // organs (sustain)
          case 3:
            v.ops[0].multi = 1;
            v.ops[0].dr = 5;
            break; // guitars
          case 4:
            v.ops[0].multi = 2;
            v.ops[0].dr = 4;
            break; // basses
          case 5:
            v.ops[0].multi = 1;
            v.ops[1].sr = 0;
            v.ops[0].dr = 1;
            break; // strings
          case 6:
            v.ops[0].multi = 1;
            v.ops[1].sr = 0;
            break; // ensemble
          case 7:
            v.ops[0].multi = 3;
            v.ops[1].sr = 0;
            break; // brass
          case 8:
            v.ops[0].multi = 1;
            v.ops[1].sr = 0;
            v.ops[0].tl = 26;
            break; // reed
          case 9:
            v.ops[0].multi = 1;
            v.ops[1].sr = 0;
            v.ops[0].tl = 28;
            break; // pipe
          case 10:
            v.ops[0].multi = 4;
            v.ops[0].wave = 1;
            break; // synth lead
          case 11:
            v.ops[0].multi = 1;
            v.ops[0].wave = 2;
            v.ops[1].sr = 0;
            break; // synth pad
          case 12:
            v.ops[0].multi = 6;
            v.ops[0].wave = 3;
            break; // synth fx
          case 13:
            v.ops[0].multi = 2;
            v.ops[0].dr = 6;
            break; // ethnic
          case 14:
            v.ops[0].multi = 8;
            v.ops[0].dr = 10;
            v.ops[0].wave = 1;
            break; // percussive
          default:
            v.ops[0].multi = 12;
            v.ops[0].wave = 4;
            v.ops[0].dr = 12;
            break; // sfx
        }
        b[i] = v;
      }
      FmVoicePatch.gmBank = b;
    }
    if (program < 0) program = 0;
    if (program > 127) program = 127;
    return FmVoicePatch.gmBank[program];
  }

  /**
   * percussion fallback for rhythm-channel notes with no bound voice: a short
   * fm hit picked by register (low = kick-ish, mid = snare-ish, high =
   * hat-ish) so drums never fall back to a melodic piano.
   */
  static drumApprox(note: number): FmVoicePatch {
    if (!FmVoicePatch.drumKit) {
      // three short percussive hits, all egType=false so they retire on their own.
      const k: FmVoicePatch[] = [];
      // kick-ish: sub carrier, fast pitch-less thump.
      k[0] = FmVoicePatch.defaultPatch();
      k[0].ops[0] = createFmOpPatch({
        multi: 0, tl: 8, ar: 15, dr: 10, sr: 0, rr: 12, sl: 15,
        ksl: 0, ksr: 0, wave: 0, dt: 0, fb: 0, am: false, vib: false, egType: false,
      });
      k[0].ops[1] = createFmOpPatch({
        multi: 0, tl: 0, ar: 15, dr: 9, sr: 0, rr: 12, sl: 15,
        ksl: 0, ksr: 0, wave: 0, dt: 0, fb: 5, am: false, vib: false, egType: false,
      });
      // snare-ish: mid noise burst (high-multi modulator, heavy feedback).
      k[1] = FmVoicePatch.defaultPatch();
      k[1].ops[0] = createFmOpPatch({
        multi: 11, tl: 4, ar: 15, dr: 9, sr: 0, rr: 11, sl: 15,
        ksl: 0, ksr: 0, wave: 0, dt: 0, fb: 7, am: false, vib: false, egType: false,
      });
      k[1].ops[1] = createFmOpPatch({
        multi: 1, tl: 2, ar: 15, dr: 8, sr: 0, rr: 11, sl: 15,
        ksl: 0, ksr: 0, wave: 0, dt: 0, fb: 0, am: false, vib: false, egType: false,
      });
      // hat-ish: short metallic tick.
      k[2] = FmVoicePatch.defaultPatch();
      k[2].ops[0] = createFmOpPatch({
        multi: 15, tl: 6, ar: 15, dr: 12, sr: 0, rr: 13, sl: 15,
        ksl: 0, ksr: 0, wave: 0, dt: 0, fb: 7, am: false, vib: false, egType: false,
      });
      k[2].ops[1] = createFmOpPatch({
        multi: 9, tl: 8, ar: 15, dr: 12, sr: 0, rr: 13, sl: 15,
        ksl: 0, ksr: 0, wave: 0, dt: 0, fb: 0, am: false, vib: false, egType: false,
      });
      FmVoicePatch.drumKit = k;
    }
    const kit = FmVoicePatch.drumKit;
    return kit[note < 44 ? 0 : note < 52 ? 1 : 2];
  }
}

type EnvPhase = "idle" | "attack" | "decay" | "sustain" | "release";

/** Envelope generator (adsr, exponential, chip-style discrete rates). */
export class FmEnvelope {
  private phase: EnvPhase = "idle";
  private level = 0.0; // 0 (silent) .. 1 (peak), linear
  private atkStep = 0.0;
  private decStep = 0.0;
  private susStep = 0.0;
  private relStep = 0.0;
  private susLevel = 0.0;
  private sustaining = true;
  private xof = false; // ignore key-off (drums ring out fully)

  /**
   * rateScale > 1 speeds every stage up (KSR key-scaling: high notes decay
   * faster on the chip).
   */
  configure(p: FmOpPatch, sampleRate: number, rateScale = 1.0): void {
    this.atkStep = rateToStep(p.ar, sampleRate, true) * rateScale;
    this.decStep = rateToStep(p.dr, sampleRate, false) * rateScale;
    this.susStep = rateToStep(p.sr, sampleRate, false) * rateScale;
    this.relStep = rateToStep(p.rr, sampleRate, false) * rateScale;
    this.susLevel = 1.0 - p.sl / 15.0; // sl 0 = top, 15 = ~silent
    this.sustaining = p.egType;
    this.xof = p.xof;
    this.phase = "idle";
    this.level = 0.0;
  }

  keyOn(): void {
    this.phase = "attack";
  }

  keyOff(): void {
    // XOF: the note ignores key-off and rings out on its own envelope. only
    // honoured for percussive shapes; a sustaining XOF voice would never retire.
    if (this.xof && !this.sustaining) return;
    if (this.phase !== "idle") this.phase = "release";
  }

  /** returns linear gain 0..1 for this sample */
  advance(): number {
    switch (this.phase) {
      case "idle":
        return 0.0;
      case "attack":
        this.level += this.atkStep <= 0.0 ? 1.0 : this.atkStep;
        if (this.level >= 1.0) {
          this.level = 1.0;
          this.phase = "decay";
        }
        break;
      case "decay":
        this.level -= this.decStep;
        if (this.level <= this.susLevel) {
          this.level = this.susLevel;
          this.phase = this.sustaining ? "sustain" : "release";
        }
        break;
      case "sustain":
        // second-decay (sr): a slow bleed toward silence, chip behaviour.
        this.level -= this.susStep;
        if (this.level <= 0.0) {
          this.level = 0.0;
          this.phase = "idle";
        }
        break;
      case "release":
        this.level -= this.relStep;
        if (this.level <= 0.0) {
          this.level = 0.0;
          this.phase = "idle";
        }
        break;
    }
    return this.level;
  }

  isFinished(): boolean {
    return this.phase === "idle";
  }
}

/** Operator: phase generator + waveform + envelope. */
export class FmOperator {
  private patch: FmOpPatch = createFmOpPatch();
  private env = new FmEnvelope();
  private sampleRate = 48000.0;
  private freqHz = 440.0;
  private phase = 0.0; // 0..1
  private phaseInc = 0.0;
  private tlGain = 1.0; // linear gain from total-level
  private kslGain = 1.0; // key-scale level attenuation (freq-dependent)
  private vibAmt = 0.0; // vibrato depth as a phase-inc factor
  private amAmt = 0.0; // tremolo depth as a linear gain span
  private nyMute = false; // operator lands above fs/2 -> silent, no alias
  private wave = 0;

  configure(p: FmOpPatch, sampleRate: number, rateScale = 1.0): void {
    this.patch = p;
    this.sampleRate = sampleRate;
    this.wave = p.wave;
    this.tlGain = tlToGain(p.tl);
    // vibrato depth (DVB 0..3) as a phase-inc factor: ~3.4/6.7/13.4/26.8
    // cents, the MA/YMF825 depth family. tremolo depth (DAM 0..3) as a
    // linear gain span: ~1.2/2.4/4.8/9.6 dB dips. both only engage when
    // VIB/AM are set.
    const kVib = [0.00196, 0.00387, 0.00774, 0.01548];
    const kTrem = [0.129, 0.242, 0.424, 0.669];
    this.vibAmt = p.vib ? kVib[p.dvb & 3] : 0.0;
    this.amAmt = p.am ? kTrem[p.dam & 3] : 0.0;
    this.env.configure(p, sampleRate, rateScale);
  }

  private recalc(): void {
    // MA/YMF825 frequency multiple: value 0 => x0.5, value n(1..15) => x n.
    // LINEAR, not the OPL doubling table.
    const m = this.patch.multi === 0 ? 0.5 : (this.patch.multi & 15);
    const detune = 1.0 + (this.patch.dt - 3.5) * 0.0006; // subtle
    this.phaseInc = (this.freqHz * m * detune) / this.sampleRate;
    // key-scale level: attenuate as the note rises above middle C,
    // 0/1.5/3/6 dB per octave by KSL.
    const kKslDbPerOct = [0.0, 1.5, 3.0, 6.0];
    const oct = Math.log2(Math.max(this.freqHz, 1.0) / 261.63);
    const att = kKslDbPerOct[this.patch.ksl & 3] * Math.max(0.0, oct);
    this.kslGain = Math.pow(10.0, -att / 20.0);
    // nyquist guard: mute an operator that lands above fs/2 instead of
    // splattering alias noise across the band.
    this.nyMute = this.phaseInc >= 0.5;
  }

  noteOn(freqHz: number): void {
    this.freqHz = freqHz;
    this.phase = 0.0;
    this.recalc();
    this.env.keyOn();
  }

  noteOff(): void {
    this.env.keyOff();
  }

  /**
   * modIn is the phase-modulation input in cycles (0 for a pure carrier).
   * lfoSin is the voice LFO value (-1..1); the operator applies its own
   * vibrato/tremolo depth from the patch when VIB/AM are enabled.
   * returns the operator output in roughly [-1, 1] scaled by tl + envelope.
   */
  tick(modIn: number, lfoSin = 0.0): number {
    const envGain = this.env.advance();
    if (this.nyMute) return 0.0; // above fs/2: silent, never alias
    let inc = this.phaseInc;
    if (this.vibAmt !== 0.0) inc *= 1.0 + this.vibAmt * lfoSin;
    this.phase += inc;
    if (this.phase >= 1.0) this.phase -= Math.floor(this.phase);
    const out = FmOperator.waveform(this.wave, this.phase + modIn);
    const amGain =
      this.amAmt !== 0.0 ? 1.0 - this.amAmt * (0.5 + 0.5 * lfoSin) : 1.0;
    return out * this.tlGain * this.kslGain * envGain * amGain;
  }

  finished(): boolean {
    return this.env.isFinished();
  }

  setBaseFreq(f: number): void {
    this.freqHz = f;
    this.recalc();
  }

  private static waveform(wave: number, phase01: number): number {
    // the OPL/YMF825 waveform family, all sine-derived. WS 0..7 are the
    // OPL3 set; the MA/SD-1 higher shapes (8..30) are approximated here as
    // the OPL set on the low 3 bits.
    const x = phase01 - Math.floor(phase01);
    const s = Math.sin(kTwoPi * x);
    switch (wave & 7) {
      case 0:
        return s; // sine
      case 1:
        return s > 0 ? s : 0.0; // half sine
      case 2:
        return Math.abs(s); // abs sine (rectified)
      case 3: {
        // quarter sine
        const q = x - Math.floor(x * 2.0) * 0.5; // fold to [0,0.5)
        return q < 0.25 ? Math.abs(Math.sin(kTwoPi * q)) : 0.0;
      }
      case 4:
        return x < 0.5 ? Math.sin(kTwoPi * 2.0 * x) : 0.0; // even sine
      case 5:
        return x < 0.5 ? Math.abs(Math.sin(kTwoPi * 2.0 * x)) : 0.0; // even abs
      case 6: {
        // soft "square": a rounded pulse (tanh-shaped) instead of a hard edge.
        return Math.tanh(s * 3.0);
      }
      default: {
        // soft saw: band-limited-ish ramp from the first few sine partials.
        const v =
          Math.sin(kTwoPi * x) +
          0.5 * Math.sin(kTwoPi * 2 * x) +
          0.333 * Math.sin(kTwoPi * 3 * x);
        return v * 0.6;
      }
    }
  }
}

// how deep a modulator drives a carrier's phase. a full-scale modulator
// (+-1) shifts the carrier by +-kModDepth cycles (~2.6 rad), the musical
// FM range yamaha voices sit in.
const kModDepth = 0.42;

/** A playing voice. */
export class FmVoice {
  channel = -1; // owning smaf channel (for stealing)
  note = -1;

  private patch: FmVoicePatch = new FmVoicePatch();
  private ops: [FmOperator, FmOperator, FmOperator, FmOperator] = [
    new FmOperator(),
    new FmOperator(),
    new FmOperator(),
    new FmOperator(),
  ];
  private sampleRate = 48000.0;
  private velocity = 1.0;
  private volume = 1.0;
  private activeFlag = false;
  private fourOp = false;
  private algo = 0;
  private opFb = [0, 0, 0, 0]; // per-operator feedback amount (0..7)
  private fbMem: [[number, number], [number, number], [number, number], [number, number]] = [
    [0, 0],
    [0, 0],
    [0, 0],
    [0, 0],
  ]; // per-op feedback history
  private lfoPhase = 0.0;
  private lfoInc = 0.0; // one LFO per voice
  private lfoSin = 0.0; // this sample's LFO value

  setSampleRate(sr: number): void {
    this.sampleRate = sr;
  }

  noteOn(patch: FmVoicePatch, freqHz: number, velocity: number): void {
    this.patch = patch;
    this.fourOp = patch.fourOp;
    this.algo = patch.algorithm & 7;
    this.velocity = Math.min(1.0, Math.max(0.0, velocity));
    for (let i = 0; i < 4; ++i) {
      this.fbMem[i][0] = this.fbMem[i][1] = 0.0;
      this.opFb[i] = patch.ops[i].fb;
    }
    // VMA/2-op voices carry feedback only in the voice header; honour it on op0.
    if (patch.feedback && !this.opFb[0]) this.opFb[0] = patch.feedback;
    // one LFO per voice, rate selected by the patch (the chip's four speeds).
    const kLfoHz = [1.8, 4.0, 6.0, 9.7];
    this.lfoInc = kLfoHz[patch.lfo & 3] / this.sampleRate;
    this.lfoPhase = 0.0;
    this.lfoSin = 0.0;
    // KSR key-scaling: envelopes speed up as the note rises (strong when the
    // op sets KSR, mild otherwise).
    const semisUp = 12.0 * Math.log2(Math.max(freqHz, 1.0) / 261.63);
    const nops = this.fourOp ? 4 : 2;
    for (let i = 0; i < nops; ++i) {
      const rs = Math.pow(2.0, semisUp / (patch.ops[i].ksr ? 24.0 : 96.0));
      this.ops[i].configure(
        patch.ops[i],
        this.sampleRate,
        Math.min(4.0, Math.max(0.5, rs)),
      );
      this.ops[i].noteOn(freqHz);
    }
    this.activeFlag = true;
  }

  noteOff(): void {
    const nops = this.fourOp ? 4 : 2;
    for (let i = 0; i < nops; ++i) this.ops[i].noteOff();
  }

  /** pitch bend / portamento */
  setPitch(freqHz: number): void {
    const nops = this.fourOp ? 4 : 2;
    for (let i = 0; i < nops; ++i) this.ops[i].setBaseFreq(freqHz);
  }

  /** channel volume 0..1 */
  setVolume(v: number): void {
    this.volume = v;
  }

  /** one mono sample, ~[-1,1] */
  tick(): number {
    if (!this.activeFlag) return 0.0;
    // advance the voice LFO once; every VIB/AM-enabled operator reads it.
    this.lfoPhase += this.lfoInc;
    if (this.lfoPhase >= 1.0) this.lfoPhase -= 1.0;
    this.lfoSin = Math.sin(2.0 * 3.14159265358979 * this.lfoPhase);
    const d = kModDepth;
    let out = 0.0;

    // the real MA/YMF825 connection algorithms. op indices 0..3 = chip
    // ops 1..4. carriers are summed; "a->b" = a modulates b's phase.
    switch (this.algo) {
      case 0: {
        // FB(1)->2        [2-op]
        const m = this.modOp(0, 0.0);
        out = this.modOp(1, m * d);
        break;
      }
      case 1: {
        // FB(1) + 2       [2-op]
        const a = this.modOp(0, 0.0);
        const b = this.modOp(1, 0.0);
        out = (a + b) * 0.5;
        break;
      }
      case 2: {
        // FB(1)+2+FB(3)+4 (all direct)
        const a = this.modOp(0, 0.0);
        const b = this.modOp(1, 0.0);
        const c = this.modOp(2, 0.0);
        const e = this.modOp(3, 0.0);
        out = (a + b + c + e) * 0.35;
        break;
      }
      case 3: {
        // (FB(1)+2->3)->4
        const a = this.modOp(0, 0.0);
        const b = this.modOp(1, 0.0);
        const c = this.modOp(2, (a + b) * d);
        out = this.modOp(3, c * d);
        break;
      }
      case 4: {
        // FB(1)->2->3->4 (serial)
        const a = this.modOp(0, 0.0);
        const b = this.modOp(1, a * d);
        const c = this.modOp(2, b * d);
        out = this.modOp(3, c * d);
        break;
      }
      case 5: {
        // FB(1)->2 + FB(3)->4
        const a = this.modOp(0, 0.0);
        const b = this.modOp(1, a * d);
        const c = this.modOp(2, 0.0);
        const e = this.modOp(3, c * d);
        out = (b + e) * 0.5;
        break;
      }
      case 6: {
        // FB(1) + 2->3->4
        const a = this.modOp(0, 0.0);
        const b = this.modOp(1, 0.0);
        const c = this.modOp(2, b * d);
        const e = this.modOp(3, c * d);
        out = (a + e) * 0.5;
        break;
      }
      default: {
        // 7: FB(1) + 2->3 + 4
        const a = this.modOp(0, 0.0);
        const b = this.modOp(1, 0.0);
        const c = this.modOp(2, b * d);
        const e = this.modOp(3, 0.0);
        out = (a + c + e) * 0.4;
        break;
      }
    }

    // all operators finished -> voice is done.
    let anyLive = false;
    const nops = this.fourOp ? 4 : 2;
    for (let i = 0; i < nops; ++i)
      if (!this.ops[i].finished()) {
        anyLive = true;
        break;
      }
    if (!anyLive) this.activeFlag = false;

    return out * this.velocity * this.volume * 0.7;
  }

  active(): boolean {
    return this.activeFlag;
  }

  // one modulator step: run op[i] with its own feedback + an external
  // phase-mod input (in cycles). returns its output.
  private modOp(i: number, extModCycles: number): number {
    let fbc = 0.0;
    if (this.opFb[i] > 0) {
      // feedback in cycles, averaged over the last two outputs (OPL trick).
      const avg = (this.fbMem[i][0] + this.fbMem[i][1]) * 0.5;
      fbc = avg * (this.opFb[i] / 24.0);
    }
    const o = this.ops[i].tick(extModCycles + fbc, this.lfoSin);
    this.fbMem[i][1] = this.fbMem[i][0];
    this.fbMem[i][0] = o;
    return o;
  }
}
