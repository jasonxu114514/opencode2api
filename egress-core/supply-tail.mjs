// Byte-offset tailing reader for the growing supply file (design §5.2/§5.3).
//
// The supply file is strictly append-only: the loop only ever appends fetch
// snapshots. This reader tracks a byte offset and returns only the lines
// appended since the last call, so a 5M-line supply is never re-read per batch.
//
// Invariants:
//   - `pos` is the byte offset just past every byte that has been CONSUMED
//     (emitted as a line). A partial line at EOF is carried (as raw bytes) until
//     its newline arrives.
//   - readNew({ limit }) emits at most `limit` lines and advances `pos` to just
//     past the last emitted newline, so a crash between batches re-reads only
//     the not-yet-screened lines (never loses supply).
//   - If the file shrinks (truncated/replaced, violating append-only), the
//     offset resets to 0 and the file is rescanned from the start.
//   - A missing file reads empty without throwing; when it appears, reading
//     resumes from offset 0.
//   - Blank/whitespace-only lines are skipped.

import fs from "node:fs";

const READ_CHUNK = 1 << 16; // 64 KiB
const NL = 0x0a;

export function createSupplyTail({ path, offset = 0 } = {}) {
  if (!path) throw new Error("supply-tail requires a path");
  let pos = Number.isFinite(offset) && offset >= 0 ? offset : 0;
  // Bytes of an unterminated line already read, sitting immediately before pos.
  let carry = Buffer.alloc(0);

  // Returns up to `limit` newly-appended complete lines (blank lines skipped).
  function readNew({ limit = Infinity } = {}) {
    let stat;
    try {
      stat = fs.statSync(path);
    } catch {
      carry = Buffer.alloc(0);
      return [];
    }

    // File shrank below our offset (truncated/replaced): rescan from 0.
    if (stat.size < pos) {
      pos = 0;
      carry = Buffer.alloc(0);
    }
    if (stat.size === pos && carry.length === 0) {
      return []; // nothing new
    }

    const fd = fs.openSync(path, "r");
    try {
      const out = [];
      const buf = Buffer.allocUnsafe(READ_CHUNK);
      // `pos` is the absolute offset of the first unconsumed byte, i.e. the
      // start of `carry`. Read new bytes from after the carried bytes.
      const entryPos = pos;
      let readFrom = pos + carry.length;
      let combined = carry;
      let start = 0; // index in `combined` of the next unemitted line

      // Emit any complete lines already present in `carry` (e.g. readNew was
      // called with a small limit and the rest of the line was already read).
      while (out.length < limit) {
        const nl = combined.indexOf(NL, start);
        if (nl === -1) break;
        const line = combined.subarray(start, nl).toString("utf8").trim();
        if (line) out.push(line);
        start = nl + 1;
      }

      while (out.length < limit) {
        const bytesRead = fs.readSync(fd, buf, 0, READ_CHUNK, readFrom);
        if (bytesRead <= 0) break; // EOF
        readFrom += bytesRead;
        const chunk = Buffer.from(buf.subarray(0, bytesRead));
        combined = combined.length ? Buffer.concat([combined, chunk]) : chunk;
        // Emit complete lines from `combined` up to the limit.
        while (out.length < limit) {
          const nl = combined.indexOf(NL, start);
          if (nl === -1) break;
          const line = combined.subarray(start, nl).toString("utf8").trim();
          if (line) out.push(line);
          start = nl + 1;
        }
      }

      // Everything before `start` is consumed; the rest is carried.
      carry = Buffer.from(combined.subarray(start));
      pos = entryPos + start;
      return out;
    } finally {
      fs.closeSync(fd);
    }
  }

  return {
    get offset() {
      return pos;
    },
    readNew,
  };
}