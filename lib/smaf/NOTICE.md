# NOTICE — TypeScript port of yamaha-smaf-player

The TypeScript modules in this directory are a port of the C++ SMAF
playback engine from **yamaha-smaf-player** by Akustikrausch:

- Upstream: https://github.com/akustikrausch/yamaha-smaf-player
- License: Apache License 2.0 (see the upstream `LICENSE` file)
- Copyright: Akustikrausch

File mapping (C++ original → this port):

| C++ source                  | TypeScript port   |
| --------------------------- | ----------------- |
| `src/smaf_file.h/.cpp`      | `smaf-file.ts`    |
| `src/ma_fm_core.h/.cpp`     | `ma-fm-core.ts`   |
| `src/smaf_voice.h/.cpp`     | `smaf-voice.ts`   |
| `src/yamaha_adpcm.h`        | `yamaha-adpcm.ts` |
| `src/ma_player.h/.cpp`      | `ma-player.ts`    |
| `example/smaf-render.cpp`   | `scripts/render-wav.ts` (repo root) |

Notes on the port:

- The port is intentionally faithful: architecture, constants, event
  decoding, voice allocation, mixing, output filter and limiter all
  follow the C++ original so renders can be compared sample-envelope
  against the reference implementation.
- `ma-player.ts` additionally includes the **format 0x03 decoder**
  (`decodeMobile3`, the 32-channel Mobile variant used by MA-5/MA-7-era
  files such as Mindbinding.mmf). That decoder was added to the local
  C++ working tree during the mmfPlayer investigation and does not
  exist in the upstream release; it is covered by the same Apache-2.0
  attribution.
- Like the original, this engine is ROM-free: General MIDI program
  numbers are served by a built-in FM approximation patch bank, not by
  Yamaha's proprietary sample ROM, which is neither shipped nor used.

Modifications from the original are limited to the C++→TypeScript
language translation (classes, typed arrays and a byte-cursor in place
of raw pointers) and the format-0x03 addition described above.
