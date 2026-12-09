/** 字节与十六进制工具。全部按小端（little-endian）处理，与 ARM 侧 str/ldr 一致。 */

export function fromHex(text: string): Uint8Array {
  const cleaned = text.replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
  if (cleaned.length % 2 !== 0) throw new Error('十六进制字符个数必须为偶数');
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function toHex(bytes: Uint8Array | number[], sep = ''): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join(sep);
}

export function concatBytes(...parts: (Uint8Array | number[])[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p instanceof Uint8Array ? p : Uint8Array.from(p), off);
    off += p.length;
  }
  return out;
}

export function readU16LE(b: Uint8Array, o = 0): number {
  return (b[o] | (b[o + 1] << 8)) >>> 0;
}

export function readU32LE(b: Uint8Array, o = 0): number {
  return ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0) as number;
}

export function writeU16LE(target: Uint8Array, o: number, v: number): void {
  target[o] = v & 0xff;
  target[o + 1] = (v >>> 8) & 0xff;
}

export function writeU32LE(target: Uint8Array, o: number, v: number): void {
  target[o] = v & 0xff;
  target[o + 1] = (v >>> 8) & 0xff;
  target[o + 2] = (v >>> 16) & 0xff;
  target[o + 3] = (v >>> 24) & 0xff;
}

export function readUIntLE(b: Uint8Array, o: number, len: number): number {
  let v = 0;
  for (let i = len - 1; i >= 0; i--) v = v * 256 + b[o + i];
  return v;
}

export function writeUIntLE(target: Uint8Array, o: number, len: number, v: number): void {
  let n = Math.max(0, Math.floor(v));
  for (let i = 0; i < len; i++) {
    target[o + i] = n & 0xff;
    n = Math.floor(n / 256);
  }
}

export function isPrintableAscii(b: number): boolean {
  return b >= 0x20 && b <= 0x7e;
}

/** 连续可打印 ASCII 片段。用于从握手载荷里捞固件版本串。 */
export function extractAsciiRuns(bytes: Uint8Array, minLen = 4): { offset: number; text: string }[] {
  const runs: { offset: number; text: string }[] = [];
  let start = -1;
  let acc = '';
  for (let i = 0; i < bytes.length; i++) {
    if (isPrintableAscii(bytes[i])) {
      if (start < 0) start = i;
      acc += String.fromCharCode(bytes[i]);
    } else {
      if (start >= 0 && acc.length >= minLen) runs.push({ offset: start, text: acc });
      start = -1;
      acc = '';
    }
  }
  if (start >= 0 && acc.length >= minLen) runs.push({ offset: start, text: acc });
  return runs;
}

export interface HexRow {
  offset: number;
  hex: string;
  ascii: string;
}

export function hexDump(bytes: Uint8Array, baseAddr = 0, perLine = 16): HexRow[] {
  const rows: HexRow[] = [];
  for (let i = 0; i < bytes.length; i += perLine) {
    const slice = bytes.subarray(i, Math.min(i + perLine, bytes.length));
    rows.push({
      offset: baseAddr + i,
      hex: toHex(slice, ' '),
      ascii: Array.from(slice)
        .map((b) => (isPrintableAscii(b) ? String.fromCharCode(b) : '.'))
        .join(''),
    });
  }
  return rows;
}

export function randomU32(): number {
  return (Math.random() * 0x100000000) >>> 0;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
