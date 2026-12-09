import { readU16LE, readUIntLE, toHex, writeUIntLE } from '../protocol/bytes';
import { decodeGb2312, encodeGb2312Fixed } from '../protocol/gb2312';

/**
 * 字段值编解码。对应 value_format.dart 里的 *Read / *Write 系列。
 *
 * 已实现：
 *   k8FrequencyRead/Write    —— 4 字节小端 / 100000（10 Hz 单位），首字节 0xFF 视为空
 *   frequencyRead/Write100khz —— 小端整数 / 10（100 kHz = 0.1 MHz 单位），首字节 0xFF 视为空
 *   k8Gb2312NameRead/Write   —— 定长 GB2312，0x00 结尾
 *   asciiValueRead/Write8/16 —— 定长 ASCII
 *   k8ScanChannelGroupRead/Write —— u16 小端信道号列表（固件 0-based，UI 1-based，0xFFFF 为空位）
 *   k8PowerOnPasswordRead/Write  —— 4 字节小端 u32（0..999999），空值为 FF FF FF FF
 *   bandGroupUseRead/Write   —— 4 字节魔数：开 = 5A 5A 98 76，关 = FF FF FF FF
 *   filterSettingRead/Write  —— 1 字节位掩码 <-> 8 位 MSB-first 0/1 数组
 *   plusOne / reductionOneNoBuffer —— 小端整数 +1 / -1
 *   valueRead10ms / valueWrite10ms —— 1 字节 * 10 ms / / 10
 *   bool / int               —— 小端整数
 *   bandSettingsGroupUseRead —— 144 B 复杂 VFO 频段表（无独立 WriteFormat），保持十六进制透出避免误写
 */

export type ValueKind = 'number' | 'text' | 'bool' | 'list' | 'hex';

export interface DecodedValue {
  kind: ValueKind;
  value: number | string | boolean | number[] | null;
  display: string;
  /** 原始字节，便于编辑时保留未识别位 */
  raw: Uint8Array;
}

export interface ValueCodec {
  kind: ValueKind;
  decode(bytes: Uint8Array): DecodedValue;
  encode(value: unknown, length: number): Uint8Array;
}

const FREQ_SCALE = 1e5;

export const frequencyCodec: ValueCodec = {
  kind: 'number',
  decode(bytes) {
    const raw = bytes.slice();
    if (bytes.length === 0) return { kind: 'hex', value: null, display: '', raw };
    if (bytes[0] === 0xff) return { kind: 'number', value: null, display: '（空）', raw };
    const intv = readUIntLE(bytes, 0, Math.min(4, bytes.length));
    const mhz = intv / FREQ_SCALE;
    return {
      kind: 'number',
      value: mhz,
      display: mhz ? mhz.toFixed(5) : '0.00000',
      raw,
    };
  },
  encode(value, length) {
    const mhz = typeof value === 'number' ? value : parseFloat(String(value) || '0');
    const out = new Uint8Array(length);
    writeUIntLE(out, 0, length, Math.round(mhz * FREQ_SCALE));
    return out;
  },
};

export const gb2312Codec: ValueCodec = {
  kind: 'text',
  decode(bytes) {
    const raw = bytes.slice();
    const text = decodeGb2312(bytes);
    return { kind: 'text', value: text, display: text || '（空）', raw };
  },
  encode(value, length) {
    return encodeGb2312Fixed(typeof value === 'string' ? value : String(value ?? ''), length);
  },
};

export const asciiCodec: ValueCodec = {
  kind: 'text',
  decode(bytes) {
    const raw = bytes.slice();
    let text = '';
    for (const b of bytes) {
      if (b === 0x00 || b === 0xff) break;
      text += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '?';
    }
    return { kind: 'text', value: text, display: text || '（空）', raw };
  },
  encode(value, length) {
    const out = new Uint8Array(length);
    const s = typeof value === 'string' ? value : String(value ?? '');
    for (let i = 0; i < Math.min(s.length, length); i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  },
};

export function intCodec(length: number): ValueCodec {
  return {
    kind: 'number',
    decode(bytes) {
      const raw = bytes.slice();
      const v = readUIntLE(bytes, 0, Math.min(length, bytes.length));
      return { kind: 'number', value: v, display: String(v), raw };
    },
    encode(value, len) {
      const out = new Uint8Array(len);
      writeUIntLE(out, 0, len, Number(value) || 0);
      return out;
    },
  };
}

export const boolCodec: ValueCodec = {
  kind: 'bool',
  decode(bytes) {
    const raw = bytes.slice();
    const on = bytes.some((b) => b !== 0);
    return { kind: 'bool', value: on, display: on ? '开' : '关', raw };
  },
  encode(value, length) {
    const out = new Uint8Array(length);
    out[0] = value ? 1 : 0;
    return out;
  },
};

export const hexCodec: ValueCodec = {
  kind: 'hex',
  decode(bytes) {
    const raw = bytes.slice();
    return { kind: 'hex', value: toHex(bytes, ' '), display: toHex(bytes, ' '), raw };
  },
  encode(value, length) {
    const s = String(value ?? '').replace(/[^0-9a-fA-F]/g, '');
    const out = new Uint8Array(length);
    for (let i = 0; i < Math.min(length, s.length / 2); i++) {
      out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  },
};

/** 扫描列表的信道号数组：u16 小端，固件存 0-based 索引，UI 为 1-based，0xFFFF 表示空位。 */
export const scanGroupCodec: ValueCodec = {
  kind: 'list',
  decode(bytes) {
    const raw = bytes.slice();
    const nums: number[] = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const v = readU16LE(bytes, i);
      if (v !== 0xffff) nums.push(v + 1);
    }
    return { kind: 'list', value: nums, display: nums.join(', '), raw };
  },
  encode(value, length) {
    const list = Array.isArray(value) ? value : [];
    const out = new Uint8Array(length).fill(0xff);
    const maxCount = Math.floor(length / 2);
    let idx = 0;
    for (const item of list) {
      if (idx >= maxCount) break;
      const n = Math.floor(Number(item));
      if (Number.isNaN(n) || n < 1) continue;
      const v = n - 1;
      out[idx * 2] = v & 0xff;
      out[idx * 2 + 1] = (v >>> 8) & 0xff;
      idx++;
    }
    return out;
  },
};

const BAND_GROUP_MAGIC = [0x5a, 0x5a, 0x98, 0x76] as const;

/** 频段组使能：4 字节魔数 5A 5A 98 76 表示开启，FF FF FF FF 表示关闭。 */
export const bandGroupUseCodec: ValueCodec = {
  kind: 'bool',
  decode(bytes) {
    const raw = bytes.slice();
    const on =
      bytes.length >= BAND_GROUP_MAGIC.length &&
      BAND_GROUP_MAGIC.every((b, i) => bytes[i] === b);
    return { kind: 'bool', value: on, display: on ? '开' : '关', raw };
  },
  encode(value, length) {
    const out = new Uint8Array(length).fill(0xff);
    if (value) {
      for (let i = 0; i < Math.min(length, BAND_GROUP_MAGIC.length); i++) {
        out[i] = BAND_GROUP_MAGIC[i];
      }
    }
    return out;
  },
};

/** 滤波器位掩码：1 字节 <-> 8 位 MSB-first 0/1 数组。 */
export const filterSettingCodec: ValueCodec = {
  kind: 'list',
  decode(bytes) {
    const raw = bytes.slice();
    if (bytes.length === 0) return { kind: 'list', value: [], display: '', raw };
    const b = bytes[0];
    const bits = Array.from({ length: 8 }, (_, i) => (b >> (7 - i)) & 1);
    return { kind: 'list', value: bits, display: bits.join(''), raw };
  },
  encode(value, length) {
    const out = new Uint8Array(length);
    if (length === 0) return out;
    let byteVal = 0;
    if (Array.isArray(value)) {
      for (let i = 0; i < Math.min(8, value.length); i++) {
        if (Number(value[i])) byteVal |= 1 << (7 - i);
      }
    } else if (typeof value === 'string') {
      const bits = value.replace(/[^01]/g, '').padStart(8, '0').slice(0, 8);
      byteVal = parseInt(bits, 2) & 0xff;
    } else if (typeof value === 'number') {
      byteVal = value & 0xff;
    }
    out[0] = byteVal;
    return out;
  },
};

/** 100 kHz（0.1 MHz）单位频率，首字节 0xFF 视为空。 */
export const frequency100khzCodec: ValueCodec = {
  kind: 'number',
  decode(bytes) {
    const raw = bytes.slice();
    if (bytes.length === 0) return { kind: 'hex', value: null, display: '', raw };
    if (bytes[0] === 0xff) return { kind: 'number', value: null, display: '（空）', raw };
    const intv = readUIntLE(bytes, 0, Math.min(4, bytes.length));
    const mhz = intv / 10;
    return { kind: 'number', value: mhz, display: intv === 0 ? '0' : String(mhz), raw };
  },
  encode(value, length) {
    if (value === null || value === undefined || String(value).trim() === '') {
      return new Uint8Array(length).fill(0xff);
    }
    const mhz = typeof value === 'number' ? value : parseFloat(String(value));
    if (Number.isNaN(mhz)) return new Uint8Array(length).fill(0xff);
    const out = new Uint8Array(length);
    writeUIntLE(out, 0, length, Math.round(mhz * 10));
    return out;
  },
};

/** 10 ms 单位时间值：byte * 10（0xFF 或空视作 0）。 */
export const value10msCodec: ValueCodec = {
  kind: 'number',
  decode(bytes) {
    const raw = bytes.slice();
    const ms = bytes.length === 0 || bytes[0] === 0xff ? 0 : bytes[0] * 10;
    return { kind: 'number', value: ms, display: String(ms), raw };
  },
  encode(value, length) {
    const out = new Uint8Array(length);
    writeUIntLE(out, 0, length, Math.round((Number(value) || 0) / 10));
    return out;
  },
};

/** 读出 +1 / 写入 -1（如呼叫信道号）。 */
export function plusOneCodec(length: number): ValueCodec {
  return {
    kind: 'number',
    decode(bytes) {
      const raw = bytes.slice();
      const v = readUIntLE(bytes, 0, Math.min(length, bytes.length)) + 1;
      return { kind: 'number', value: v, display: String(v), raw };
    },
    encode(value, len) {
      const out = new Uint8Array(len);
      const n = Math.max(0, Math.round(Number(value) || 0) - 1);
      writeUIntLE(out, 0, len, n);
      return out;
    },
  };
}

/** 开机密码：4 字节小端 u32（0..999999），首字节 0xFF 或 > 999999 视为空，空值写 FF FF FF FF。 */
export const powerOnPasswordCodec: ValueCodec = {
  kind: 'text',
  decode(bytes) {
    const raw = bytes.slice();
    if (bytes.length === 0 || bytes[0] === 0xff) {
      return { kind: 'text', value: '', display: '（空）', raw };
    }
    const v = readUIntLE(bytes, 0, Math.min(4, bytes.length));
    if (v > 999999) {
      return { kind: 'text', value: '', display: '（空）', raw };
    }
    const s = String(v);
    return { kind: 'text', value: s, display: s, raw };
  },
  encode(value, length) {
    const s = String(value ?? '').trim();
    if (!s) return new Uint8Array(length).fill(0xff);
    const n = parseInt(s, 10);
    if (Number.isNaN(n) || n < 0 || n > 999999) {
      return new Uint8Array(length).fill(0xff);
    }
    const out = new Uint8Array(length);
    writeUIntLE(out, 0, length, n);
    return out;
  },
};

/** 返回 null 表示“未实现专用编解码”，由调用方回退到十六进制。 */
export function codecFor(readFormat: string | undefined, length = 1): ValueCodec | null {
  switch (readFormat) {
    case 'k8FrequencyRead':
    case 'k8FrequencyWrite':
      return frequencyCodec;
    case 'frequencyRead100khz':
    case 'frequencyWrite100khz':
      return frequency100khzCodec;
    case 'k8Gb2312NameRead':
      return gb2312Codec;
    case 'asciiValueRead':
      return asciiCodec;
    case 'k8ScanChannelGroupRead':
      return scanGroupCodec;
    case 'k8PowerOnPasswordRead':
      return powerOnPasswordCodec;
    case 'bandGroupUseRead':
      return bandGroupUseCodec;
    case 'filterSettingRead':
      return filterSettingCodec;
    case 'plusOne':
      return plusOneCodec(length);
    case 'valueRead10ms':
      return value10msCodec;
    case 'bandSettingsGroupUseRead':
      return hexCodec;
    default:
      return null;
  }
}
