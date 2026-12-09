import { GB2312_LEAD_MIN, GB2312_TABLE_B64, GB2312_TRAIL_COUNT, GB2312_TRAIL_MIN } from './gb2312-table';

/**
 * GB2312 编解码。表由本地 Python 的 gb2312 codec 离线生成（7445 项）。
 * 电台里的信道名/设备名是 16 字节定长 GB2312，未用满的部分补 0x00。
 */

let table: Uint16Array | null = null;
let reverse: Map<string, number> | null = null;

function loadTable(): Uint16Array {
  if (table) return table;
  const bin = atob(GB2312_TABLE_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  table = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
  return table;
}

function loadReverse(): Map<string, number> {
  if (reverse) return reverse;
  const t = loadTable();
  reverse = new Map<string, number>();
  for (let i = 0; i < t.length; i++) {
    if (t[i]) reverse.set(String.fromCharCode(t[i]), i);
  }
  return reverse;
}

export function decodeGb2312(bytes: Uint8Array): string {
  const t = loadTable();
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x00 || b === 0xff) break;
    if (b < 0x80) {
      out += String.fromCharCode(b);
      continue;
    }
    if (i + 1 >= bytes.length) break;
    const idx = (b - GB2312_LEAD_MIN) * GB2312_TRAIL_COUNT + (bytes[i + 1] - GB2312_TRAIL_MIN);
    if (idx >= 0 && idx < t.length && t[idx]) {
      out += String.fromCharCode(t[idx]);
      i++;
    } else {
      out += '?';
      i++;
    }
  }
  return out;
}

export function encodeGb2312(text: string): Uint8Array {
  const rev = loadReverse();
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) {
      out.push(code);
      continue;
    }
    const idx = rev.get(ch);
    if (idx === undefined) {
      out.push(0x3f); // '?' —— GB2312 之外的字符无法编码
    } else {
      out.push(GB2312_LEAD_MIN + Math.floor(idx / GB2312_TRAIL_COUNT));
      out.push(GB2312_TRAIL_MIN + (idx % GB2312_TRAIL_COUNT));
    }
  }
  return Uint8Array.from(out);
}

/** 定长 GB2312 字段：编码后补 0x00 至 length，超长截断（不切半个汉字）。 */
export function encodeGb2312Fixed(text: string, length: number): Uint8Array {
  const encoded = encodeGb2312(text);
  const out = new Uint8Array(length);
  let n = Math.min(encoded.length, length);
  if (n < encoded.length && n > 0 && encoded[n - 1] >= 0x80) n -= 1; // 避免截断双字节字符
  out.set(encoded.subarray(0, n), 0);
  return out;
}

/** 该字符串是否全部落在 GB2312 可编码范围内。 */
export function canEncodeGb2312(text: string): boolean {
  const rev = loadReverse();
  for (const ch of text) {
    if (ch.codePointAt(0)! < 0x80) continue;
    if (!rev.has(ch)) return false;
  }
  return true;
}
