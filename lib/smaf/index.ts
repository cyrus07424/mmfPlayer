/*
 * SPDX-License-Identifier: Apache-2.0
 * Copyright (c) Akustikrausch — yamaha-smaf-player
 *
 * Barrel module for the TypeScript port of yamaha-smaf-player.
 * See NOTICE.md in this directory.
 */

export { SmafFile, TrackChunk } from "./smaf-file";
export type { WaveData } from "./smaf-file";
export {
  FmEnvelope,
  FmOperator,
  FmVoice,
  FmVoicePatch,
  createFmOpPatch,
} from "./ma-fm-core";
export type { FmOpPatch } from "./ma-fm-core";
export { parseVoiceExclusive } from "./smaf-voice";
export type { ParsedVoice, PcmParams, VoiceKey } from "./smaf-voice";
export { YamahaAdpcm } from "./yamaha-adpcm";
export { MaPlayer, smafHuffmanInflate } from "./ma-player";
export type { SmafNote } from "./ma-player";
