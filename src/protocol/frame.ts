import { concatBytes, readU16LE, toHex, writeU16LE } from './bytes';
import { crc16x25 } from './crc';

/**
 * K8 / K82 共用帧封装（k8_frame_codec.dart 指令级还原）：
 *
 *   0    1   0xAB 0xCD            帧头
 *   2    2   LEN   u16 LE         = PLEN + 4（覆盖 TYPE..PAYLOAD 的长度）
 *   4    2   TYPE  u16 LE         消息号
 *   6    2   PLEN  u16 LE         数据段长度
 *   8    PLEN PAYLOAD
 *   8+PLEN 2 CRC16 u16 LE         CRC-16/X-25，计算域 = TYPE|PLEN|PAYLOAD（见下）
 *   10+PLEN 2 0xDC 0xBA           帧尾
 *
 * 整帧 = PLEN + 12 字节；最小帧 12 字节（PLEN = 0，重启帧即此形态）。
 *
 * CRC = crc16x25(raw.subarray(4, 8 + PLEN))   // TYPE(2) + PLEN(2) + PAYLOAD
 */

export const FRAME_HEAD = [0xab, 0xcd] as const;
export const FRAME_TAIL = [0xdc, 0xba] as const;
export const FRAME_OVERHEAD = 12;
export const MAX_PLEN = 4096;

export const FrameErrorCode = {
  invalidHeader: 0,
  invalidTail: 1,
  invalidLength: 2,
  invalidCrc: 3,
  invalidPayloadLength: 4,
  timeout: 5,
} as const;
export type FrameErrorCode = (typeof FrameErrorCode)[keyof typeof FrameErrorCode];

export const FRAME_ERROR_TEXT: Record<FrameErrorCode, string> = {
  [FrameErrorCode.invalidHeader]: '帧头错误（非 AB CD）',
  [FrameErrorCode.invalidTail]: '帧尾错误（非 DC BA）',
  [FrameErrorCode.invalidLength]: '长度错误（LEN ≠ PLEN + 4 或总长不足）',
  [FrameErrorCode.invalidCrc]: 'CRC 校验失败',
  [FrameErrorCode.invalidPayloadLength]: '数据长度与声明不符',
  [FrameErrorCode.timeout]: '等待响应超时',
};

export interface KFrame {
  type: number;
  payload: Uint8Array;
  plen: number;
  crc: number;
  raw: Uint8Array;
}

export type DecodeResult =
  | { ok: true; frame: KFrame }
  | { ok: false; code: FrameErrorCode; message: string; raw: Uint8Array };

export function encodeFrame(type: number, payload: Uint8Array): Uint8Array {
  const plen = payload.length;
  if (plen > MAX_PLEN) throw new Error(`载荷过长：${plen} > ${MAX_PLEN}`);
  const out = new Uint8Array(plen + FRAME_OVERHEAD);
  out[0] = FRAME_HEAD[0];
  out[1] = FRAME_HEAD[1];
  writeU16LE(out, 2, plen + 4);
  writeU16LE(out, 4, type);
  writeU16LE(out, 6, plen);
  out.set(payload, 8);
  // 计算域 TYPE|PLEN|PAYLOAD，即帧内 offset 4..8+PLEN（不含 LEN / 帧头 / 帧尾）
  writeU16LE(out, 8 + plen, crc16x25(out.subarray(4, 8 + plen)));
  out[10 + plen] = FRAME_TAIL[0];
  out[11 + plen] = FRAME_TAIL[1];
  return out;
}

export function decodeFrame(raw: Uint8Array): DecodeResult {
  if (raw.length < FRAME_OVERHEAD) {
    return {
      ok: false,
      code: FrameErrorCode.invalidLength,
      message: `帧长 ${raw.length} 小于最小帧长 ${FRAME_OVERHEAD}`,
      raw,
    };
  }
  if (raw[0] !== FRAME_HEAD[0] || raw[1] !== FRAME_HEAD[1]) {
    return { ok: false, code: FrameErrorCode.invalidHeader, message: '帧头必须为 AB CD', raw };
  }
  const declaredLen = readU16LE(raw, 2);
  const type = readU16LE(raw, 4);
  const plen = readU16LE(raw, 6);

  if (declaredLen !== plen + 4) {
    return {
      ok: false,
      code: FrameErrorCode.invalidLength,
      message: `LEN=${declaredLen} 与 PLEN+4=${plen + 4} 不一致`,
      raw,
    };
  }
  if (plen + FRAME_OVERHEAD !== raw.length) {
    return {
      ok: false,
      code: FrameErrorCode.invalidLength,
      message: `实际帧长 ${raw.length} 与 PLEN+12=${plen + FRAME_OVERHEAD} 不一致`,
      raw,
    };
  }
  if (raw[10 + plen] !== FRAME_TAIL[0] || raw[11 + plen] !== FRAME_TAIL[1]) {
    return { ok: false, code: FrameErrorCode.invalidTail, message: '帧尾必须为 DC BA', raw };
  }
  const payload = raw.subarray(8, 8 + plen);
  const crc = readU16LE(raw, 8 + plen);
  const expect = crc16x25(raw.subarray(4, 8 + plen));
  if (crc !== expect) {
    return {
      ok: false,
      code: FrameErrorCode.invalidCrc,
      message: `CRC 不符：帧内 0x${toHex([crc & 0xff, crc >> 8])}，计算 0x${toHex([
        expect & 0xff,
        expect >> 8,
      ])}`,
      raw,
    };
  }
  return { ok: true, frame: { type, payload, plen, crc, raw } };
}

export interface StreamPushResult {
  frames: KFrame[];
  errors: { code: FrameErrorCode; message: string; raw: Uint8Array }[];
  dropped: Uint8Array | null;
}

/**
 * BLE 通知流重组：一次 notify 可能只包含半帧，也可能粘连多帧。
 * 这里按 AB CD 定界 + LEN 求总长，收满即切；校验失败则每次前移 1 字节重新同步。
 */
export class FrameStream {
  private buf: Uint8Array = new Uint8Array(0);

  reset(): void {
    this.buf = new Uint8Array(0);
  }

  get pending(): number {
    return this.buf.length;
  }

  push(chunk: Uint8Array): StreamPushResult {
    const frames: KFrame[] = [];
    const errors: StreamPushResult['errors'] = [];
    let dropped: Uint8Array | null = null;

    if (chunk.length) this.buf = concatBytes(this.buf, chunk);

    for (;;) {
      if (this.buf.length < 2) break;
      // 找帧头
      let start = -1;
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 0xab && this.buf[i + 1] === 0xcd) {
          start = i;
          break;
        }
      }
      if (start < 0) {
        // 没有帧头：保留末尾可能是半个帧头的 1 字节
        dropped = concatBytes(dropped ?? new Uint8Array(0), this.buf.subarray(0, this.buf.length - 1));
        this.buf = this.buf.subarray(this.buf.length - 1);
        break;
      }
      if (start > 0) {
        dropped = concatBytes(dropped ?? new Uint8Array(0), this.buf.subarray(0, start));
        this.buf = this.buf.subarray(start);
      }
      if (this.buf.length < 8) break; // 连 LEN/PLEN 都没收全

      const plen = readU16LE(this.buf, 6);
      if (plen > MAX_PLEN) {
        errors.push({
          code: FrameErrorCode.invalidLength,
          message: `PLEN=${plen} 超出上限，丢弃 1 字节重新同步`,
          raw: this.buf.subarray(0, 8),
        });
        dropped = concatBytes(dropped ?? new Uint8Array(0), this.buf.subarray(0, 1));
        this.buf = this.buf.subarray(1);
        continue;
      }
      const total = plen + FRAME_OVERHEAD;
      if (this.buf.length < total) break; // 半帧，继续等

      const candidate = this.buf.subarray(0, total);
      const decoded = decodeFrame(candidate);
      if (decoded.ok) {
        frames.push(decoded.frame);
        this.buf = this.buf.subarray(total);
      } else {
        errors.push({ code: decoded.code, message: decoded.message, raw: candidate.slice() });
        dropped = concatBytes(dropped ?? new Uint8Array(0), candidate.subarray(0, 1));
        this.buf = this.buf.subarray(1);
      }
    }
    return { frames, errors, dropped };
  }
}

export interface FrameFieldRow {
  label: string;
  offset: string;
  value: string;
  note?: string;
}

/** 给 UI 用的逐字段拆解视图。 */
export function describeFrame(raw: Uint8Array): FrameFieldRow[] {
  if (raw.length < 8) {
    return [{ label: '原始数据', offset: '0', value: toHex(raw, ' '), note: '不足最小帧长' }];
  }
  const plen = readU16LE(raw, 6);
  const rows: FrameFieldRow[] = [
    { label: '帧头', offset: '0..1', value: toHex(raw.subarray(0, 2), ' ') },
    {
      label: 'LEN',
      offset: '2..3',
      value: `${readU16LE(raw, 2)} (0x${readU16LE(raw, 2).toString(16).toUpperCase()})`,
      note: '应为 PLEN + 4',
    },
    {
      label: 'TYPE',
      offset: '4..5',
      value: `${readU16LE(raw, 4)} (0x${readU16LE(raw, 4).toString(16).toUpperCase()})`,
      note: '消息号',
    },
    { label: 'PLEN', offset: '6..7', value: `${plen}` },
    {
      label: 'PAYLOAD',
      offset: `8..${8 + plen - 1}`,
      value: plen ? toHex(raw.subarray(8, Math.min(8 + plen, 8 + 64)), ' ') + (plen > 64 ? ' …' : '') : '（空）',
      note: `${plen} 字节`,
    },
  ];
  if (raw.length >= plen + FRAME_OVERHEAD) {
    const crc = readU16LE(raw, 8 + plen);
    const calc = crc16x25(raw.subarray(4, 8 + plen));
    rows.push({
      label: 'CRC16',
      offset: `${8 + plen}..${9 + plen}`,
      value: `0x${crc.toString(16).toUpperCase().padStart(4, '0')}`,
      note: crc === calc ? '校验通过' : `应为 0x${calc.toString(16).toUpperCase().padStart(4, '0')}`,
    });
    rows.push({ label: '帧尾', offset: `${10 + plen}..${11 + plen}`, value: toHex(raw.subarray(10 + plen, 12 + plen), ' ') });
  }
  return rows;
}
