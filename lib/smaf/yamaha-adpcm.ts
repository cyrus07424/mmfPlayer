/*
 * SPDX-License-Identifier: Apache-2.0
 * Copyright (c) Akustikrausch — yamaha-smaf-player
 *
 * TypeScript port of src/yamaha_adpcm.h from yamaha-smaf-player
 * (https://github.com/akustikrausch/yamaha-smaf-player), Apache License 2.0.
 * See NOTICE.md in this directory.
 */

/**
 * yamaha-adpcm.ts -- the 4-bit yamaha adpcm codec used by smaf ATR / stream-pcm.
 * ----------------------------------------------------------------------------
 * this is the YM2608 (opna) adpcm-b family, the same 4-bit codec yamaha reused
 * across their fm parts. one nibble in, one 16-bit sample out, with an adaptive
 * step size. the algorithm below is the published open form (delta built from
 * the step fraction, then a small step-adaptation table). it decodes to plain
 * int16 pcm; the mixer resamples it to the device rate.
 *
 * nibble order is the one wrinkle: MA files pack two codes per byte and the two
 * references disagree on which nibble comes first. we default to high-nibble-
 * first (standard for the yamaha chips) and expose the flag so the mixer can
 * flip it if a specific file decodes to hash.
 */

function clamp16(v: number): number {
  return v < -32768 ? -32768 : v > 32767 ? 32767 : v;
}

export class YamahaAdpcm {
  private last = 0;
  private step = 127;

  reset(): void {
    this.last = 0;
    this.step = 127;
  }

  /** decode one 4-bit code to a 16-bit pcm sample. */
  decodeNibble(code: number): number {
    let delta = this.step >> 3;
    if (code & 1) delta += this.step >> 2;
    if (code & 2) delta += this.step >> 1;
    if (code & 4) delta += this.step;
    if (code & 8) delta = -delta;
    this.last = clamp16(this.last + delta);
    // step adaptation (opna-b table, expressed as the published ratios)
    switch (code & 7) {
      case 0:
      case 1:
      case 2:
      case 3:
        this.step = Math.floor((this.step * 115) / 128);
        break;
      case 4:
        this.step = Math.floor((this.step * 307) / 256);
        break;
      case 5:
        this.step = Math.floor((this.step * 409) / 256);
        break;
      case 6:
        this.step = this.step * 2;
        break;
      default:
        // 7
        this.step = Math.floor((this.step * 307) / 128);
        break;
    }
    this.step = Math.min(24576, Math.max(127, this.step));
    return this.last;
  }

  /**
   * decode a whole packed buffer to int16 pcm. highNibbleFirst chooses which
   * 4 bits of each byte are decoded first.
   */
  decodeAll(data: Uint8Array, highNibbleFirst = true): Int16Array {
    this.reset();
    const out = new Int16Array(data.length * 2);
    for (let i = 0; i < data.length; ++i) {
      const b = data[i];
      const hi = (b >> 4) & 0x0f;
      const lo = b & 0x0f;
      if (highNibbleFirst) {
        out[i * 2] = this.decodeNibble(hi);
        out[i * 2 + 1] = this.decodeNibble(lo);
      } else {
        out[i * 2] = this.decodeNibble(lo);
        out[i * 2 + 1] = this.decodeNibble(hi);
      }
    }
    return out;
  }
}
