// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * Small, fast data structures for deterministic puzzle searches (sliding-block, sokoban generators).
 * Pure TS, no DOM.
 */

/** growable Int32 buffer */
export class IntBuf {
  a: Int32Array;
  n = 0;
  constructor(cap = 1024) {
    this.a = new Int32Array(cap);
  }
  push(v: number) {
    if (this.n === this.a.length) {
      const b = new Int32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
}

/** growable Float64 buffer (exact integer keys < 2^53) */
export class FloatBuf {
  a: Float64Array;
  n = 0;
  constructor(cap = 1024) {
    this.a = new Float64Array(cap);
  }
  push(v: number) {
    if (this.n === this.a.length) {
      const b = new Float64Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
}

/** open-addressing hash map: exact double key (< 2^53) → int id. ~3× faster than Map for large doubles. */
export class KeyIndex {
  keys: Float64Array;
  vals: Int32Array;
  mask: number;
  size = 0;
  constructor(cap: number) {
    let c = 16;
    while (c < cap * 2) c *= 2;
    this.keys = new Float64Array(c);
    this.vals = new Int32Array(c).fill(-1);
    this.mask = c - 1;
  }
  private slot(k: number): number {
    const lo = k >>> 0;
    const hi = (k / 4294967296) >>> 0;
    let h = Math.imul(lo ^ Math.imul(hi, 0x9e3779b1), 0x85ebca6b);
    h ^= h >>> 15;
    let i = h & this.mask;
    while (this.vals[i] !== -1 && this.keys[i] !== k) i = (i + 1) & this.mask;
    return i;
  }
  get(k: number): number {
    return this.vals[this.slot(k)]!;
  }
  set(k: number, v: number) {
    if ((this.size + 1) * 2 > this.vals.length) this.grow();
    const i = this.slot(k);
    if (this.vals[i] === -1) this.size++;
    this.keys[i] = k;
    this.vals[i] = v;
  }
  /** insert k → v if absent and return -1; otherwise return the existing value (one probe sequence) */
  getOrAdd(k: number, v: number): number {
    if ((this.size + 1) * 2 > this.vals.length) this.grow();
    const i = this.slot(k);
    const old = this.vals[i]!;
    if (old !== -1) return old;
    this.size++;
    this.keys[i] = k;
    this.vals[i] = v;
    return -1;
  }
  private grow() {
    const {keys, vals} = this;
    this.keys = new Float64Array(keys.length * 2);
    this.vals = new Int32Array(vals.length * 2).fill(-1);
    this.mask = this.vals.length - 1;
    this.size = 0;
    for (let i = 0; i < vals.length; i++) if (vals[i] !== -1) this.set(keys[i]!, vals[i]!);
  }
}

