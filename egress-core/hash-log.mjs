// Durable screened-config dedupe log (design §5.2).
//
// An open-addressed hash table of 64-bit truncated sha256 digests. This is the
// compact storage shape the design pins:
//   - table:  ~8M slots x 8B = 64MB BigUint64Array + 8MB occupancy bytes
//   - order:  BigUint64Array of recent digests (insertion order) for rotation
//             and persistence — 40MB at 5M entries (NOT a JS array of BigInt
//             objects, which would cost ~300MB)
//   - persisted as a binary file of 8-byte digests (5M x 8B = 40MB)
//
// Occupancy is a SEPARATE byte array, NOT a stolen bit of the digest: a digest
// is any 64-bit value (mix64 can emit every value, including one with bit 63
// set and 0n), so no bit can be reserved as a marker without corrupting keys.
//
// Rotation is AMORTIZED: once the order log exceeds maxEntries it is trimmed to
// keepRatio*maxEntries (keeping the most recent), so a rebuild happens once per
// ~(1-keepRatio)*maxEntries adds rather than on every add.

import fs from "node:fs";
import crypto from "node:crypto";
import { canonicalUri } from "./harvest-ingest.mjs";

const MAX_LOAD = 0.7;
const KEEP_RATIO = 0.9;

// Splitmix64 finalizer: avalanches the low bits of a sha256 digest so the
// table's low-bit slot index is well distributed.
function mix64(x) {
  x = BigInt.asUintN(64, x);
  x = BigInt.asUintN(64, (x ^ (x >> 30n)) * 0xbf58476d1ce4e5b9n);
  x = BigInt.asUintN(64, (x ^ (x >> 27n)) * 0x94d049bb133111ebn);
  return BigInt.asUintN(64, x ^ (x >> 31n));
}

// Map a config URI to a stable 64-bit digest. Same canonical config (fragment
// stripped) -> same digest, regardless of display name.
export function digestOf(uri) {
  const canon = canonicalUri(uri);
  if (!canon) return null;
  const digest = crypto.createHash("sha256").update(canon).digest();
  let value = 0n;
  for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(digest[i]);
  return mix64(value);
}

function slotIndex(digest, capacity) {
  return Number(mix64(digest) & BigInt(capacity - 1));
}

export function createHashLog({ path, maxEntries = 2_000_000, initialCapacity = 1024 } = {}) {
  if (!path) throw new Error("hash-log requires a path");
  let capacity = 1;
  while (capacity < initialCapacity) capacity <<= 1;

  let slots = new BigUint64Array(capacity); // digest per slot (0n is valid data)
  let used = new Uint8Array(capacity);      // 1 = slot occupied, 0 = empty
  let size = 0;

  // Insertion-ordered digests as a compact BigUint64Array.
  let order = new BigUint64Array(Math.min(1024, Math.max(16, maxEntries > 0 ? maxEntries : 1024)));
  let orderLen = 0;

  function orderPush(digest) {
    if (orderLen === order.length) {
      const cap = maxEntries > 0 ? Math.min(order.length * 2, maxEntries) : order.length * 2;
      const next = new BigUint64Array(Math.max(cap, orderLen + 1));
      next.set(order.subarray(0, orderLen));
      order = next;
    }
    order[orderLen++] = digest;
  }

  function rebuildTable(digests) {
    slots = new BigUint64Array(capacity);
    used = new Uint8Array(capacity);
    size = digests.length;
    for (let k = 0; k < digests.length; k++) {
      const digest = digests[k];
      let i = slotIndex(digest, capacity);
      while (used[i] === 1) i = (i + 1) & (capacity - 1);
      slots[i] = digest;
      used[i] = 1;
    }
  }

  function rehash() {
    const oldSlots = slots;
    const oldUsed = used;
    capacity <<= 1;
    slots = new BigUint64Array(capacity);
    used = new Uint8Array(capacity);
    for (let j = 0; j < oldSlots.length; j++) {
      if (oldUsed[j] === 0) continue;
      const digest = oldSlots[j];
      let i = slotIndex(digest, capacity);
      while (used[i] === 1) i = (i + 1) & (capacity - 1);
      slots[i] = digest;
      used[i] = 1;
    }
  }

  function growIfNeeded() {
    if (size + 1 > capacity * MAX_LOAD) rehash();
  }

  function insert(digest) {
    let i = slotIndex(digest, capacity);
    while (used[i] === 1) {
      if (slots[i] === digest) return false; // already present
      i = (i + 1) & (capacity - 1);
    }
    slots[i] = digest;
    used[i] = 1;
    size++;
    orderPush(digest);
    return true;
  }

  // Amortized rotation: when the order log exceeds maxEntries, keep the most
  // recent floor(maxEntries * KEEP_RATIO) digests and rebuild. Doing this only
  // when the log is full gives O(1) amortized rotation instead of an O(n)
  // rebuild on every add.
  function rotateIfNeeded() {
    if (maxEntries <= 0 || orderLen <= maxEntries) return;
    const keep = Math.max(1, Math.floor(maxEntries * KEEP_RATIO));
    const kept = order.slice(orderLen - keep, orderLen);
    const next = new BigUint64Array(keep);
    next.set(kept);
    order = next;
    orderLen = keep;
    rebuildTable(kept);
  }

  const log = {
    get size() {
      return size;
    },
    has(digest) {
      if (typeof digest !== "bigint") return false;
      let i = slotIndex(digest, capacity);
      while (used[i] === 1) {
        if (slots[i] === digest) return true;
        i = (i + 1) & (capacity - 1);
      }
      return false;
    },
    add(digest) {
      if (typeof digest !== "bigint") return false;
      // Grow BEFORE inserting so the new entry (and all existing ones) land in
      // a table with headroom; inserting into a too-full table and growing
      // after would orphan entries.
      growIfNeeded();
      const inserted = insert(digest);
      if (inserted) rotateIfNeeded();
      return inserted;
    },
    fromDigests(digests) {
      for (const d of digests) this.add(d);
    },
    // Write the stored digests (insertion order) to the binary file.
    persist() {
      const buf = Buffer.alloc(orderLen * 8);
      for (let i = 0; i < orderLen; i++) buf.writeBigUInt64BE(order[i], i * 8);
      const tmp = path + ".tmp";
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, path);
    },
    clear() {
      try { fs.rmSync(path, { force: true }); } catch { /* ignore */ }
    },
  };

  // Load existing on-disk digests (if any) into the table.
  if (fs.existsSync(path)) {
    try {
      const buf = fs.readFileSync(path);
      const n = Math.floor(buf.length / 8);
      // Pre-reserve the order array for the load so we don't repeatedly double.
      if (maxEntries > 0 ? n <= maxEntries : true) {
        order = new BigUint64Array(Math.max(n, 16));
      }
      for (let i = 0; i < n; i++) log.add(buf.readBigUInt64BE(i * 8));
    } catch {
      // Corrupt log: start fresh rather than crash the harvester.
    }
  }

  return log;
}