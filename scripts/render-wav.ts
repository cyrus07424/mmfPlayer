/*
 * SPDX-License-Identifier: Apache-2.0
 * Copyright (c) Akustikrausch — yamaha-smaf-player
 *
 * TypeScript port of example/smaf-render.cpp from yamaha-smaf-player
 * (https://github.com/akustikrausch/yamaha-smaf-player), Apache
 * License 2.0. See lib/smaf/NOTICE.md.
 *
 * render-wav.ts -- decode a yamaha smaf (.mmf) ringtone to a wav file.
 *
 *   npm run smaf:render -- tune.mmf out.wav [seconds]
 *
 * (the npm script compiles lib/smaf + this file with tsconfig.smaf.json
 * into .smaf-build/ and runs the result with node.)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { SmafFile } from "../lib/smaf/smaf-file";
import { MaPlayer } from "../lib/smaf/ma-player";

function writeWav(path: string, s: Float32Array, rate: number): void {
  const nb = s.length * 2; // 2 bytes per sample
  const chunk = 36 + nb;
  const byteRate = rate * 2 * 2;
  const buf = Buffer.alloc(44 + nb);
  let o = 0;
  const wStr = (v: string): void => {
    buf.write(v, o, "ascii");
    o += v.length;
  };
  const w32 = (v: number): void => {
    buf.writeUInt32LE(v >>> 0, o);
    o += 4;
  };
  const w16 = (v: number): void => {
    buf.writeUInt16LE(v & 0xffff, o);
    o += 2;
  };
  wStr("RIFF");
  w32(chunk);
  wStr("WAVE");
  wStr("fmt ");
  w32(16);
  w16(1);
  w16(2);
  w32(rate);
  w32(byteRate);
  w16(4);
  w16(16);
  wStr("data");
  w32(nb);
  for (let i = 0; i < s.length; ++i) {
    let v = Math.trunc(s[i] * 32767.0);
    v = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    buf.writeInt16LE(v, o);
    o += 2;
  }
  writeFileSync(path, buf);
}

function main(): number {
  const [, , input, output, secondsArg] = process.argv;
  if (!input || !output) {
    console.log("usage: smaf:render <tune.mmf> <out.wav> [seconds]");
    return 2;
  }
  const seconds = secondsArg ? parseFloat(secondsArg) : 0; // 0 = whole song
  const rate = 44100;

  const bytes = new Uint8Array(readFileSync(input));
  if (bytes.length < 12) {
    console.log(`cannot read ${input}`);
    return 1;
  }

  const file = new SmafFile();
  if (!file.parse(bytes)) {
    console.log(`not a valid SMAF file: ${input}`);
    return 1;
  }
  console.log(
    `SMAF: title='${file.title}' vendor='${file.vendor}' tracks=${file.tracks.length}`,
  );

  const player = new MaPlayer();
  if (!player.init(file, rate)) {
    console.log("no playable score track");
    return 1;
  }

  const total = seconds > 0 ? Math.trunc(seconds * rate) : Number.POSITIVE_INFINITY;
  const chunks: Float32Array[] = [];
  const buf = new Float32Array(1024 * 2);
  let done = 0;
  let peak = 0;
  while (done < total) {
    const want = Math.min(1024, total - done);
    const got = player.render(buf, want);
    if (got <= 0) break;
    const part = buf.slice(0, got * 2);
    for (let i = 0; i < part.length; ++i) {
      const a = Math.abs(part[i]);
      if (a > peak) peak = a;
    }
    chunks.push(part);
    done += got;
  }
  const out = new Float32Array(done * 2);
  let off = 0;
  for (const part of chunks) {
    out.set(part, off);
    off += part.length;
  }
  writeWav(output, out, rate);
  console.log(`wrote ${output} (${done} frames, peak ${peak.toFixed(3)})`);
  return peak > 0.001 ? 0 : 3; // exit 3 = parsed + played, but silent
}

process.exit(main());
