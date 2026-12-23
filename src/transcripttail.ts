// Read just enough of a transcript's END to hold the current turn.
//
// The Stop hook used to read the whole JSONL. Transcripts grow without bound —
// a long-lived console that handles images reached 2.19 GB — and past 2 GiB
// Bun does not throw, it panics ("integer does not fit in destination type"):
// the hook died before posting, so every answer of that console silently
// stopped reaching Telegram. Well before that point each turn end also cost a
// multi-second read of the entire file.
//
// The turn is at the end of the file, so read a window from the end and widen
// it until it contains the turn boundary (the last real user prompt). A window
// that begins mid-file starts inside a line; that first, partial line is
// dropped. A window without the boundary holds only entries of the current
// turn, so giving up at the cap can lose the turn's EARLIEST text blocks but
// can never leak a previous turn's answer.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { holdsTurnStart } from "./transcript.ts";

export const TAIL_START_BYTES = 1024 * 1024;
export const TAIL_MAX_BYTES = 256 * 1024 * 1024;

export function readTurnTail(
  path: string,
  startBytes = TAIL_START_BYTES,
  maxBytes = TAIL_MAX_BYTES,
): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    let want = Math.min(size, Math.max(1, startBytes));
    for (;;) {
      const from = size - want;
      const buf = Buffer.allocUnsafe(want);
      let got = 0;
      while (got < want) {
        const n = readSync(fd, buf, got, want - got, from + got);
        if (n <= 0) break;
        got += n;
      }
      let text = buf.subarray(0, got).toString("utf8");
      if (from > 0) {
        const nl = text.indexOf("\n");
        text = nl < 0 ? "" : text.slice(nl + 1);
      }
      if (from === 0 || want >= maxBytes || holdsTurnStart(text)) return text;
      want = Math.min(size, maxBytes, want * 4);
    }
  } finally {
    closeSync(fd);
  }
}
