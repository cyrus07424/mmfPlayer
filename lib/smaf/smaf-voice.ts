/*
 * SPDX-License-Identifier: Apache-2.0
 * Copyright (c) Akustikrausch — yamaha-smaf-player
 *
 * TypeScript port of src/smaf_voice.h and src/smaf_voice.cpp from
 * yamaha-smaf-player (https://github.com/akustikrausch/yamaha-smaf-player),
 * Apache License 2.0. See NOTICE.md in this directory.
 */

/**
 * smaf-voice.ts -- decode yamaha VM35 / VMA voice exclusives into an
 * FmVoicePatch.
 * ----------------------------------------------------------------------------
 * a smaf file that uses a custom instrument carries it as a yamaha sysex
 * blob in the setup chunk (Mtsu) or inline in the sequence: 43 79 06/07
 * 7F 01 ... for the MA-3/MA-5 form, 43 03 ... for the MA-1/2 form. this
 * turns those bytes into the parameters the fm core wants. files that only
 * use the chip's built-in gm bank carry NO such blob; those channels fall
 * back to the core's own gm patch set.
 *
 * byte layouts per the go-smaf voice/{vm35fm,vmafm}.go reference (read as
 * spec), as in the C++ original.
 */

import { FmOpPatch, FmVoicePatch, createFmOpPatch } from "./ma-fm-core";

/**
 * which instrument slot a voice binds to. captured from bank-select +
 * program-change on the channel; drumNote != 0 marks a percussion voice.
 */
export interface VoiceKey {
  bankMSB: number;
  bankLSB: number;
  pc: number;
  drumNote: number;
}

/** pcm (sampled) voice: a drum or sampled instrument that plays an Mwa/Awa wave. */
export interface PcmParams {
  fs: number; // sampling rate from the body (Hz)
  waveId: number; // binds to the Mwa/Awa wave with this number
  loopPt: number; // loop point (sample index into the decoded wave)
  endPt: number; // end point  (sample index; 0 = whole wave)
  loop: boolean; // RM flag: loop between loopPt and endPt
  env: FmOpPatch; // AR/DR/SR/RR/SL/TL reused for the amplitude EG
}

export interface ParsedVoice {
  key: VoiceKey;
  patch: FmVoicePatch;
  pcm: PcmParams; // valid when isPcm
  isPcm: boolean; // pcm voices play a sampled wave, not fm
  valid: boolean;
}

function createParsedVoice(): ParsedVoice {
  return {
    key: { bankMSB: 0, bankLSB: 0, pc: 0, drumNote: 0 },
    patch: FmVoicePatch.defaultPatch(),
    pcm: {
      fs: 8000,
      waveId: 0,
      loopPt: 0,
      endPt: 0,
      loop: false,
      env: createFmOpPatch(),
    },
    isPcm: false,
    valid: false,
  };
}

// basic-octave code -> semitone transpose. BO 0 = +12, 1 = 0, 2 = -12, 3 = -24.
function boToSemitones(bo: number): number {
  switch (bo & 3) {
    case 0:
      return 12;
    case 1:
      return 0;
    case 2:
      return -12;
    default:
      return -24;
  }
}

// panpot 0..31 -> -1..+1 (0..14 = left, 15 = centre, 16..31 = right).
function panpotToPan(pp: number): number {
  pp &= 31;
  if (pp === 15) return 0.0;
  if (pp < 15) return -(15 - pp) / 15.0;
  return (pp - 15) / 16.0;
}

// the fm core (FmVoice.tick) implements ALL 8 smaf/YMF825 connection
// algorithms directly, so pass the real algorithm straight through.
// alg 0/1 are 2-op, 2..7 are 4-op.
function applyAlg(v: FmVoicePatch, alg: number): void {
  alg &= 7;
  v.fourOp = alg >= 2;
  v.algorithm = alg;
}

// apply the shared 3-global + 7-byte/op VM35 body starting at g[off].
function applyVm35Body(
  g: Uint8Array,
  off: number,
  n: number,
  operatorCount: number,
  v: FmVoicePatch,
): void {
  if (n < 3) return;
  const bo = g[off + 1] & 0x03;
  const pp = (g[off + 1] >> 3) & 0x1f;
  const pe = (g[off + 2] >> 5) & 1;
  const alg = g[off + 2] & 0x07;
  applyAlg(v, alg);
  v.noteShift = boToSemitones(bo);
  v.panDefault = pe ? panpotToPan(pp) : 0.0;
  v.lfo = (g[off + 2] >> 6) & 0x03; // voice LFO rate (vm35fm.go Global+2)

  let op = off + 3;
  const count = Math.min(4, Math.max(1, operatorCount));
  for (let i = 0; i < count; ++i) {
    if (op - off + 7 > n) break;
    const o: FmOpPatch = v.ops[i];
    o.sr = (g[op] >> 4) & 0x0f;
    o.ksr = g[op] & 0x01;
    // op+0 bit1 = SUS (keep-sustain-after-keyoff, inert on YMF825). the
    // sustaining-vs-percussive selector is governed by SR!=0, matching the
    // VMA->VM35 derivation (SR = EGT ? 0 : RR).
    o.egType = o.sr !== 0;
    o.rr = (g[op + 1] >> 4) & 0x0f;
    o.dr = g[op + 1] & 0x0f;
    o.ar = (g[op + 2] >> 4) & 0x0f;
    o.sl = g[op + 2] & 0x0f;
    o.tl = (g[op + 3] >> 2) & 0x3f;
    o.ksl = g[op + 3] & 0x03;
    o.xof = ((g[op] >> 3) & 1) !== 0; // ignore key-off (drums ring out)
    o.am = ((g[op + 4] >> 4) & 1) !== 0; // EAM
    o.dam = (g[op + 4] >> 5) & 3; // tremolo depth
    o.vib = (g[op + 4] & 1) !== 0; // EVB
    o.dvb = (g[op + 4] >> 1) & 3; // vibrato depth
    o.multi = (g[op + 5] >> 4) & 0x0f;
    o.dt = g[op + 5] & 0x07;
    o.wave = (g[op + 6] >> 3) & 0x1f;
    o.fb = g[op + 6] & 0x07; // feedback is PER-OPERATOR on YMF825
    if (i === 0) v.feedback = o.fb; // also expose op0's fb on the header
    op += 7;
  }
  // 2-op voices leave ops[2..3] at defaults (harmless; core only ticks 2).
}

// un-pack the MA-3 (VM3Exclusive) form into the plain VM35 body,
// byte-for-byte per go-smaf voice/vm35fm.go Read(). the packed data is 36
// bytes (4 global + 8 per op). carriers live at raw[op*8] (stealing
// SR/RR/AR/TL bit7) and at raw[8+op*8] (stealing MUL/WS bit7); raw[0]
// doubles as the global carrier. after restoring the stolen bits we splice
// out the carriers to build the standard 3-global + 7/op stream.
function applyMa3Packed(
  body: Uint8Array,
  bodyOff: number,
  n: number,
  operatorCount: number,
  v: FmVoicePatch,
): void {
  const raw = new Uint8Array(36);
  const copy = Math.min(n, 36);
  for (let i = 0; i < copy; ++i) raw[i] = body[bodyOff + i];

  raw[2] = raw[2] | ((raw[0] << 2) & 0x80); // PANPOT bit7
  raw[3] = raw[3] | ((raw[0] << 3) & 0x80); // ALG-area bit7
  for (let op = 0; op < 4; ++op) {
    raw[4 + op * 8] = raw[4 + op * 8] | ((raw[op * 8] << 4) & 0x80); // SR
    raw[5 + op * 8] = raw[5 + op * 8] | ((raw[op * 8] << 5) & 0x80); // RR
    raw[6 + op * 8] = raw[6 + op * 8] | ((raw[op * 8] << 6) & 0x80); // AR
    raw[7 + op * 8] = raw[7 + op * 8] | ((raw[op * 8] << 7) & 0x80); // TL
    raw[10 + op * 8] = raw[10 + op * 8] | ((raw[8 + op * 8] << 2) & 0x80); // MUL
    raw[11 + op * 8] = raw[11 + op * 8] | ((raw[8 + op * 8] << 3) & 0x80); // WS
  }
  // fixed = raw[1:4] (3 global) + per op raw[4+op*8:8+op*8] + raw[9+op*8:12+op*8]
  const fixed = new Uint8Array(3 + 7 * 4);
  fixed[0] = raw[1];
  fixed[1] = raw[2];
  fixed[2] = raw[3];
  let w = 3;
  for (let op = 0; op < 4; ++op) {
    fixed[w++] = raw[4 + op * 8];
    fixed[w++] = raw[5 + op * 8];
    fixed[w++] = raw[6 + op * 8];
    fixed[w++] = raw[7 + op * 8];
    fixed[w++] = raw[9 + op * 8];
    fixed[w++] = raw[10 + op * 8];
    fixed[w++] = raw[11 + op * 8];
  }
  applyVm35Body(fixed, 0, w, operatorCount, v);
}

// operator count from the algorithm nibble (alg 0-1 = 2op, 2-7 = 4op).
function opCountFromAlg(alg: number): number {
  return (alg & 7) <= 1 ? 2 : 4;
}

/**
 * parse ONE exclusive payload (the bytes between the F0 length and the
 * trailing F7, i.e. starting at the 0x43 maker id). returns valid=false for
 * anything we do not synthesise (unknown makers / sub-forms).
 *
 * `p` is the payload buffer and `n` the payload length (starting at p[0]).
 */
export function parseVoiceExclusive(p: Uint8Array, n: number): ParsedVoice {
  const out = createParsedVoice();
  if (!p || n < 5) return out;
  if (p[0] !== 0x43) return out; // not a yamaha maker id

  // MA-3 / MA-5 long form: 43 79 06|07 7F 01 [bank...] body
  if (
    n >= 11 &&
    p[1] === 0x79 &&
    (p[2] === 0x06 || p[2] === 0x07) &&
    p[3] === 0x7f &&
    p[4] === 0x01
  ) {
    out.key.bankMSB = p[5];
    out.key.bankLSB = p[6];
    out.key.pc = p[7];
    out.key.drumNote = p[8];
    const voiceType = p[9];
    if (voiceType !== 0) {
      // PCM (sampled) voice
      out.isPcm = true;
      const b = 10; // body offset
      const bn = n - 10;
      if (bn >= 16) {
        const pc = out.pcm;
        pc.fs = (p[b] << 8) | p[b + 1]; // Fs, u16 BE
        pc.env.tl = (p[b + 7] >> 2) & 0x3f; // TL
        pc.env.sr = (p[b + 4] >> 4) & 0x0f; // SR
        pc.env.rr = (p[b + 5] >> 4) & 0x0f; // RR
        pc.env.dr = p[b + 5] & 0x0f; // DR
        pc.env.ar = (p[b + 6] >> 4) & 0x0f; // AR
        pc.env.sl = p[b + 6] & 0x0f; // SL
        pc.env.egType = pc.env.sr !== 0;
        pc.loopPt = (p[b + 11] << 8) | p[b + 12]; // LP, u16 BE (sample idx)
        pc.endPt = (p[b + 13] << 8) | p[b + 14]; // EP, u16 BE
        pc.loop = (p[b + 15] & 0x80) !== 0; // RM flag
        pc.waveId = p[b + 15] & 0x7f; // WaveID
        if (pc.fs < 2000 || pc.fs > 48000) pc.fs = 8000;
        out.valid = true;
      }
      return out;
    }
    const bodyOff = 10;
    const bn = n - 10;
    // we need the algorithm to know the op count. in the MA-5 DIRECT form
    // the alg lives in global body byte 2. in the MA-3 PACKED form byte 2
    // is still PANPOT and the alg sits in byte 3.
    const algByte = p[2] === 0x06 ? 3 : 2;
    const alg = bn > algByte ? p[bodyOff + algByte] & 0x07 : 0;
    const ops = opCountFromAlg(alg);
    if (p[2] === 0x06) applyMa3Packed(p, bodyOff, bn, ops, out.patch); // MA-3 packed
    else applyVm35Body(p, bodyOff, bn, ops, out.patch); // MA-5 direct
    out.valid = true;
    return out;
  }

  // MA-5 short form: 43 05 01 [bankLSB] [pc] body
  if (n >= 6 && p[1] === 0x05 && p[2] === 0x01) {
    out.key.bankMSB = 0;
    out.key.bankLSB = p[3];
    out.key.pc = p[4];
    const bodyOff = 5;
    const bn = n - 5;
    const alg = bn >= 3 ? p[bodyOff + 2] & 0x07 : 0;
    applyVm35Body(p, bodyOff, bn, opCountFromAlg(alg), out.patch);
    out.valid = true;
    return out;
  }

  // MA-1 / MA-2 (VMA) form. header per go-smaf vmapc.go: 43 03 [Enigma]
  // [Bank][PC] then the voice body (2 global + 5 bytes/op). the note
  // stream selects the voice by (Bank, PC), so getting these offsets
  // right is what makes the file's real instruments bind instead of
  // falling back to the gm approximation.
  if (n >= 7 && p[1] === 0x03) {
    out.key.bankMSB = 0;
    out.key.bankLSB = p[3] & 0x7f; // Bank (bit7 = drum bank, masked off here)
    out.key.pc = p[4]; // PC
    const g = 5; // body starts after the header
    const gn = n - 5;
    if (gn >= 2) {
      const fb = (p[g] >> 3) & 0x07;
      const alg = p[g] & 0x07; // g[1] = the 0x01 enigma constant
      applyAlg(out.patch, alg);
      out.patch.feedback = fb;
      out.patch.lfo = (p[g] >> 6) & 3; // voice LFO rate
      const count = opCountFromAlg(alg);
      let op = g + 2;
      for (let i = 0; i < count; ++i) {
        if (op - g + 5 > gn) break;
        const o: FmOpPatch = out.patch.ops[i];
        // VMAFMOperator.Read (vmafm.go): +0 MULT|VIB(b3)|EGT(b2)|SUS(b1)|KSR(b0)
        o.multi = (p[op] >> 4) & 0x0f;
        o.vib = (p[op] & 0x08) !== 0; // VIB  (bit3)
        const egt = (p[op] & 0x04) !== 0; // EGT  (bit2)
        o.ksr = p[op] & 0x01;
        o.rr = (p[op + 1] >> 4) & 0x0f;
        o.dr = p[op + 1] & 0x0f;
        o.ar = (p[op + 2] >> 4) & 0x0f;
        o.sl = p[op + 2] & 0x0f;
        o.tl = (p[op + 3] >> 2) & 0x3f;
        o.ksl = p[op + 3] & 0x03;
        // +4: DVB(b7-6) | DAM(b5-4) | AM(b3) | WS(b2-0)
        o.am = (p[op + 4] & 0x08) !== 0;
        o.dvb = (p[op + 4] >> 6) & 3;
        o.dam = (p[op + 4] >> 4) & 3;
        o.wave = p[op + 4] & 0x07;
        // VMAFMOperator.ToVM35: SR = EGT ? 0 : RR ; sustaining if SR != 0.
        o.sr = egt ? 0 : (p[op + 1] >> 4) & 0x0f;
        o.egType = o.sr !== 0;
        if (i === 0) o.fb = fb; // VMA feedback lands on op0
        op += 5;
      }
      out.valid = true;
    }
    return out;
  }

  return out; // unknown yamaha sub-form
}
