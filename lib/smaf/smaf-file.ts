/*
 * SPDX-License-Identifier: Apache-2.0
 * Copyright (c) Akustikrausch — yamaha-smaf-player
 *
 * TypeScript port of src/smaf_file.h and src/smaf_file.cpp from
 * yamaha-smaf-player (https://github.com/akustikrausch/yamaha-smaf-player),
 * Apache License 2.0. See NOTICE.md in this directory.
 */

/**
 * smaf-file.ts -- yamaha smaf (.mmf) container parser.
 * ----------------------------------------------------------------------------
 * smaf is what yamaha's MA-series phone chips (MA-1/2/3/5, the YMU762 family)
 * ate for breakfast between 1999 and ~2008. every "polyphonic ringtone" you
 * heard on a samsung/lg/sharp/panasonic of that era was one of these files.
 *
 * the container is dead simple: big-endian TLV chunks, 4-byte ascii id +
 * 4-byte size, the whole file wrapped in one 'MMMD' chunk and closed with a
 * CRC-16 over everything before it. the 4th character of a track chunk id
 * is NOT ascii, it is the track number ('MTR\x05' = score track 5). two
 * generations of score track live inside:
 *
 *   format 0x00  "HandyPhone Standard"  (MA-1/MA-2)  4 voices, 2-byte events
 *   format 0x01  "Mobile Standard, huffman-compressed" (MA-3/5)
 *   format 0x02  "Mobile Standard, uncompressed"       (MA-3/5) 16-ch,
 *                midi-flavoured status bytes + variable-length delta times
 *   format 0x03  "Mobile Standard, 32-channel variant" (MA-5/MA-7 era;
 *                see ma-player.ts decodeMobile3)
 */

// big-endian readers. smaf is BE end to end.
function be32(d: Uint8Array, p: number): number {
  return (
    ((d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]) >>> 0
  );
}

// a chunk id whose first 3 chars are printable ascii. the 4th is allowed to
// be a raw track number (MTR\x05) so we only vet the first three.
function idLooksSane(d: Uint8Array, p: number): boolean {
  for (let i = 0; i < 3; ++i) if (d[p + i] < 0x20 || d[p + i] > 0x7e) return false;
  return true;
}

function id3(d: Uint8Array, p: number, s: string): boolean {
  return (
    d[p] === s.charCodeAt(0) && d[p + 1] === s.charCodeAt(1) && d[p + 2] === s.charCodeAt(2)
  );
}

// shift-jis -> utf-8, just enough for the ascii-clean tag values real files
// carry. full kanji round-trip is not worth a table here; non-ascii bytes
// become placeholders so a japanese title at least does not crash.
function sjisToUtf8Best(d: Uint8Array, start: number, n: number): string {
  let out = "";
  for (let i = 0; i < n; ++i) {
    const b = d[start + i];
    if (b === 0) break;
    if (b < 0x80) {
      out += String.fromCharCode(b);
      continue;
    }
    out += "?";
    // skip a trail byte for a double-byte lead range
    if ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc)) {
      if (i + 1 < n && d[start + i + 1] !== 0) ++i;
    }
  }
  return out;
}

/**
 * Wave payloads (Mtsp/Mwa stream pcm + ATR/Awa audio-track pcm).
 * a good half of real-world .mmf files are mostly THIS: a tiny score that
 * triggers one big adpcm sample of the actual song. wave numbers are bound
 * to notes via bank-select on the stream-pcm banks.
 */
export interface WaveData {
  number: number; // Mwa/Awa id byte (1-based in the wild)
  formatByte: number; // raw wave-type byte 1 (channels/codec)
  samplingRate: number; // decoded from wave-type bytes
  bitsPerSample: number; // 4 = yamaha adpcm, 8/16 = pcm
  channels: number;
  adpcm: boolean;
  data: Uint8Array; // raw codec bytes, NOT decoded here
}

function createWaveData(): WaveData {
  return {
    number: 0,
    formatByte: 0,
    samplingRate: 0,
    bitsPerSample: 4,
    channels: 1,
    adpcm: true,
    data: new Uint8Array(0),
  };
}

/** One MTR* / ATR* track. */
export class TrackChunk {
  trackNumber = 0; // 4th byte of the chunk id
  isAudioTrack = false; // ATR* (pcm-only track) vs MTR* (score)
  formatType = -1; // 0x00/0x01/0x02/0x03 (see banner)
  sequenceType = 0; // 0x00 stream / 0x01 sub-sequence
  durationTimeBase = 0; // raw byte, use timeBaseMs() to decode
  gateTimeBase = 0;
  channelStatus: Uint8Array = new Uint8Array(0); // HandyPhone: 2 B, Mobile: 16 B, fmt3: 32 B
  setupData: Uint8Array = new Uint8Array(0); // Mtsu payload: voice exclusives
  sequenceData: Uint8Array = new Uint8Array(0); // Mtsq payload: the event stream
  waves: WaveData[] = []; // Mtsp/Mwa (score-track pcm)

  /**
   * the timebase byte -> milliseconds-per-tick table from the spec.
   * 0x02 (4 ms) is what practically every real file uses. unknown values
   * fall back to 4 ms so a weird file still plays at a sane speed.
   */
  static timeBaseMs(raw: number): number {
    switch (raw) {
      case 0x00:
        return 1.0;
      case 0x01:
        return 2.0;
      case 0x02:
        return 4.0;
      case 0x03:
        return 5.0;
      case 0x10:
        return 1.0; // seen in the wild alongside 0x11
      case 0x11:
        return 2.0;
      case 0x12:
        return 4.0;
      case 0x13:
        return 5.0;
      default:
        return 4.0;
    }
  }
}

/** A parsed SMAF file. */
export class SmafFile {
  // contents info (CNTI)
  contentsClass = -1; // 0x00 yamaha / 0x01+ vendor
  contentsType = -1;
  codeType = -1; // charset of OPDA strings (0x01 sjis, ...)

  // OPDA/Dch metadata
  title = ""; // 'ST'
  artist = ""; // 'AN' / 'AR'
  writer = ""; // 'SW' / 'WW'
  copyright = ""; // 'CR'
  vendor = ""; // 'VN'

  tracks: TrackChunk[] = [];

  /** cheap magic probe: 'MMMD' + a sane BE32 size. */
  static looksLikeSmaf(d: Uint8Array): boolean {
    if (!d || d.length < 12) return false;
    if (!(d[0] === 0x4d && d[1] === 0x4d && d[2] === 0x4d && d[3] === 0x44))
      return false; // 'MMMD'
    const sz = be32(d, 4);
    // the declared size must be plausible: it covers everything after the
    // 8-byte MMMD header, minus the CRC trailer. allow slack both ways.
    return sz >= 8 && sz <= d.length; // trailer + off-by-crc tolerated
  }

  /**
   * full parse. returns false on anything structurally broken; a file that
   * parses but has no playable track is the CALLER's problem to report.
   * tolerant of the classic real-world sins (crc missing, size off by the
   * crc trailer, unknown vendor chunks) because handsets were too.
   */
  parse(d: Uint8Array): boolean {
    this.tracks = [];
    this.title = "";
    this.artist = "";
    this.writer = "";
    this.copyright = "";
    this.vendor = "";
    this.contentsClass = this.contentsType = this.codeType = -1;

    if (!SmafFile.looksLikeSmaf(d)) return false;

    const declared = be32(d, 4);
    // the payload region: after MMMD header, bounded by declared size
    // (which excludes the crc trailer) but never past the actual buffer.
    const end = Math.min(8 + declared, d.length);

    let pos = 8;
    while (pos + 8 <= end) {
      if (!idLooksSane(d, pos)) {
        ++pos;
        continue;
      }
      let sz = be32(d, pos + 4);
      const body = pos + 8;
      if (body + sz > d.length) sz = d.length - body; // clamp to real bytes

      if (id3(d, pos, "CNT")) this.parseCnti(d, body, sz);
      else if (id3(d, pos, "OPD")) this.parseOpda(d, body, sz);
      else if (id3(d, pos, "MTR")) this.parseScoreTrack(d, body, sz, d[pos + 3]);
      else if (id3(d, pos, "ATR")) this.parseAudioTrack(d, body, sz, d[pos + 3]);
      // MTSU/MTSP at top-level, MMMD-nested vendor chunks, etc. -> skipped.

      pos = body + sz;
      if (sz === 0) ++pos; // never spin on a zero-size chunk
    }

    // a file with at least one track (score or audio) is a successful
    // parse; "nothing playable" is a judgement the caller makes via
    // playableScoreTracks.
    return this.tracks.length > 0;
  }

  /**
   * convenience: the "best" score track to play. real files carry either
   * one HandyPhone track set (MTR0-3, play them all) or one Mobile track
   * (MTR5/6/7). returns indices into tracks.
   */
  playableScoreTracks(): number[] {
    const out: number[] = [];
    // prefer score tracks with an actual sequence. if a file is pure ATR
    // audio (rare), fall back to the audio tracks so it still makes sound.
    for (let i = 0; i < this.tracks.length; ++i)
      if (!this.tracks[i].isAudioTrack && this.tracks[i].sequenceData.length > 0)
        out.push(i);
    if (out.length === 0)
      for (let i = 0; i < this.tracks.length; ++i)
        if (this.tracks[i].isAudioTrack) out.push(i);
    return out;
  }

  private decodeText(d: Uint8Array, start: number, n: number): string {
    // codeType 0x00/0x01 = shift-jis in practice; anything else we treat as
    // ascii/latin passthrough (european handset dumps are plain ascii).
    if (this.codeType <= 0x01) return sjisToUtf8Best(d, start, n);
    let s = "";
    for (let i = 0; i < n && d[start + i]; ++i) s += String.fromCharCode(d[start + i]);
    return s;
  }

  private parseCnti(d: Uint8Array, p: number, n: number): void {
    // contents info: class, type, codeType, copy-status, copy-count ...
    // only the first three bytes matter to us; the rest is DRM bookkeeping
    // that never affected playback.
    if (n >= 1) this.contentsClass = d[p];
    if (n >= 2) this.contentsType = d[p + 1];
    if (n >= 3) this.codeType = d[p + 2];
  }

  private parseOpda(d: Uint8Array, p: number, n: number): void {
    // OPDA holds one or more Dch* (data-chunk) sub-chunks. each Dch carries
    // a run of "KEY value" fields; the classic ones are 2-letter tags. we
    // walk the sub-chunks and, inside each, scan for the known 2-char tags
    // followed by their length-prefixed value. real files are loose about
    // this, so we stay defensive and never read past n.
    let pos = 0;
    while (pos + 8 <= n) {
      const c = p + pos;
      if (!id3(d, c, "Dch")) {
        ++pos;
        continue; // resync on garbage
      }
      let sz = be32(d, c + 4);
      const body = pos + 8;
      if (body + sz > n) sz = n - body;
      // scan the Dch body for 2-letter tag + BE16 length + value.
      const b = p + body;
      const bn = sz;
      let i = 0;
      while (i + 4 <= bn) {
        const k0 = String.fromCharCode(d[b + i]);
        const k1 = String.fromCharCode(d[b + i + 1]);
        // a tag key is two uppercase ascii letters.
        const isKey = k0 >= "A" && k0 <= "Z" && k1 >= "A" && k1 <= "Z";
        if (!isKey) {
          ++i;
          continue;
        }
        const vlen = (d[b + i + 2] << 8) | d[b + i + 3];
        const vpos = i + 4;
        if (vpos + vlen > bn) {
          ++i;
          continue;
        }
        const val = this.decodeText(d, b + vpos, vlen);
        const key = k0 + k1;
        if (key === "ST") this.title = val;
        else if (key === "AN") this.artist = val;
        else if (key === "AR") {
          if (!this.artist) this.artist = val;
        } else if (key === "SW") this.writer = val;
        else if (key === "WW") {
          if (!this.writer) this.writer = val;
        } else if (key === "CR") this.copyright = val;
        else if (key === "VN") this.vendor = val;
        i = vpos + vlen;
      }
      pos = body + sz;
    }
  }

  private parseWaves(d: Uint8Array, p: number, n: number, t: TrackChunk): void {
    // Mtsp (stream pcm) / a bare wave region contains MspI (info) + Mwa*
    // wave payloads (score track), or for ATR it is Atsq + Awa*. we harvest
    // the raw Mwa/Awa bytes + their format byte; decode happens later.
    let pos = 0;
    while (pos + 8 <= n) {
      const c = p + pos;
      const isMwa = id3(d, c, "Mwa");
      const isAwa = id3(d, c, "Awa");
      if (!isMwa && !isAwa) {
        ++pos;
        continue;
      }
      let sz = be32(d, c + 4);
      const body = pos + 8;
      if (body + sz > n) sz = n - body;
      const w = createWaveData();
      w.number = d[c + 3]; // 4th id byte = wave number
      if (sz >= 2) {
        // wave-type: [formatByte][more]. we keep the raw bytes and a
        // best-effort decode of the sampling-rate class.
        w.formatByte = d[p + body];
        const fmt2 = d[p + body + 1];
        // low nibble of fmt2 tends to encode the rate class; adpcm = 4-bit.
        w.adpcm = true; // MA phone audio is overwhelmingly yamaha adpcm
        w.bitsPerSample = 4;
        w.channels = 1;
        // sampling-rate class table (spec): 0=4k,1=8k,2=11.025k,3=22.05k...
        switch (fmt2 & 0x0f) {
          case 0:
            w.samplingRate = 4000;
            break;
          case 1:
            w.samplingRate = 8000;
            break;
          case 2:
            w.samplingRate = 11025;
            break;
          case 3:
            w.samplingRate = 22050;
            break;
          case 4:
            w.samplingRate = 44100;
            break;
          default:
            w.samplingRate = 8000;
            break;
        }
        const dataOff = body + 2;
        if (dataOff < body + sz)
          w.data = d.slice(p + dataOff, p + body + sz);
      }
      t.waves.push(w);
      pos = body + sz;
    }
  }

  private parseScoreTrack(d: Uint8Array, p: number, n: number, trackNo: number): void {
    if (n < 4) return;
    const t = new TrackChunk();
    t.trackNumber = trackNo;
    t.isAudioTrack = false;
    t.formatType = d[p];
    t.sequenceType = d[p + 1];
    t.durationTimeBase = d[p + 2];
    t.gateTimeBase = d[p + 3];

    // channel-status width depends on the generation:
    //   fmt 0x00 HandyPhone : 2 bytes  (header total 6)
    //   fmt 0x01/0x02 Mobile: 16 bytes (header total 20)
    //   fmt 0x03            : 32 bytes (header total 36)
    const chStatusLen = t.formatType === 0x00 ? 2 : t.formatType === 0x03 ? 32 : 16;
    let hdr = 4 + chStatusLen;
    if (hdr > n) hdr = n;
    t.channelStatus = d.slice(p + 4, p + hdr);

    // walk the inner sub-chunks: Mtsu (setup/voices), Mtsq (sequence),
    // Mtsp (stream pcm block), MspI (stream info). unknown ids are skipped.
    let pos = hdr;
    while (pos + 8 <= n) {
      const c = p + pos;
      if (!idLooksSane(d, c)) {
        ++pos;
        continue;
      }
      let sz = be32(d, c + 4);
      const body = pos + 8;
      if (body + sz > n) sz = n - body;
      if (id3(d, c, "Mts") && d[c + 3] === 0x75)
        t.setupData = d.slice(p + body, p + body + sz); // 'u'
      else if (id3(d, c, "Mts") && d[c + 3] === 0x71)
        t.sequenceData = d.slice(p + body, p + body + sz); // 'q'
      else if (id3(d, c, "Mts") && d[c + 3] === 0x70)
        this.parseWaves(d, p + body, sz, t); // 'p'
      pos = body + sz;
      if (sz === 0) ++pos;
    }
    this.tracks.push(t);
  }

  private parseAudioTrack(d: Uint8Array, p: number, n: number, trackNo: number): void {
    if (n < 4) return;
    const t = new TrackChunk();
    t.trackNumber = trackNo;
    t.isAudioTrack = true;
    t.formatType = d[p];
    t.sequenceType = d[p + 1];
    // ATR header: fmt, seqType, timebase(?), then wave-type, then Atsq + Awa*.
    // audio tracks are a secondary path (a score track usually already
    // carries the song via Mtsp). we harvest waves + sequence for completeness.
    let pos = 4;
    while (pos + 8 <= n) {
      const c = p + pos;
      if (!idLooksSane(d, c)) {
        ++pos;
        continue;
      }
      let sz = be32(d, c + 4);
      const body = pos + 8;
      if (body + sz > n) sz = n - body;
      if (id3(d, c, "Ats") && d[c + 3] === 0x71)
        t.sequenceData = d.slice(p + body, p + body + sz); // 'q'
      else if (id3(d, c, "Awa")) this.parseWaves(d, c, 8 + sz, t); // exactly THIS chunk
      pos = body + sz;
      if (sz === 0) ++pos;
    }
    this.tracks.push(t);
  }
}
