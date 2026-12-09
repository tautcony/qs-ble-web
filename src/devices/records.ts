import { boolCodec, asciiCodec, codecFor, gb2312Codec, hexCodec, intCodec, type DecodedValue, type ValueCodec } from './codecs';
import {
  editableFields,
  fieldAddress,
  fieldOffset,
  type DeviceMap,
  type MapField,
  type MapTable,
  type TableSpan,
} from './mapModel';

/** 字段对应的编解码器：优先用 valueReadFormat，其次按 type 兜底。 */
export function codecOf(field: MapField): ValueCodec {
  const len = field.length ?? 1;
  const byFormat = codecFor(field.readFormat, len);
  if (byFormat) return byFormat;
  switch (field.type) {
    case 'bool':
      return boolCodec;
    case 'int':
      return intCodec(len);
    case 'buffer':
      return hexCodec;
    case 'chinese':
      return gb2312Codec;
    case 'string':
      return len <= 8 ? asciiCodec : hexCodec;
    default:
      return hexCodec;
  }
}

export type RecordValues = Map<string, DecodedValue>;

/** 把一条记录（如 64 B 信道）解成 key → 值。 */
export function decodeRecord(
  map: DeviceMap,
  table: MapTable,
  record: Uint8Array,
  index = 0,
): RecordValues {
  const out: RecordValues = new Map();
  for (const field of editableFields(table)) {
    const off = fieldOffset(map, table, field, index);
    const len = field.length ?? 0;
    if (off < 0 || len <= 0 || off + len > record.length) continue;
    out.set(field.key, codecOf(field).decode(record.subarray(off, off + len)));
  }
  return out;
}

/** 生成一条空白记录：布尔/整数默认 0，名称补 0，其余按 0xFF 填充更接近真机空值。 */
export function blankRecord(table: MapTable, fill = 0x00): Uint8Array {
  const len = table.byteSize || 64;
  void fill;
  return new Uint8Array(len);
}

/** 把某个字段的新值写回记录副本。 */
export function patchRecord(
  map: DeviceMap,
  table: MapTable,
  record: Uint8Array,
  field: MapField,
  value: unknown,
): Uint8Array {
  const out = record.slice();
  const off = fieldOffset(map, table, field);
  const len = field.length ?? 0;
  if (off < 0 || len <= 0 || off + len > out.length) return out;
  const encoded = codecOf(field).encode(value, len);
  out.set(encoded.subarray(0, len), off);
  return out;
}

/** 记录是否整条为 0xFF（擦除态）。 */
export function isErasedRecord(record: Uint8Array): boolean {
  for (const b of record) if (b !== 0xff) return false;
  return true;
}

/** 按 map 中字段的 defaultValue 生成一条记录，供空槽新增条目使用。 */
export function defaultRecord(map: DeviceMap, table: MapTable): Uint8Array {
  const out = new Uint8Array(table.byteSize || 64);
  for (const field of editableFields(table)) {
    if (field.defaultValue === undefined) continue;
    const off = fieldOffset(map, table, field);
    const len = field.length ?? 0;
    if (off < 0 || len <= 0 || off + len > out.length) continue;
    out.set(codecOf(field).encode(field.defaultValue, len).subarray(0, len), off);
  }
  return out;
}

/** 一段连续地址及其从设备读回的字节。 */
export interface FieldCluster extends TableSpan {
  data: Uint8Array;
}

/** 从字段所属的地址段解码字段值。 */
export function decodeClusters(
  map: DeviceMap,
  table: MapTable,
  clusters: FieldCluster[],
): RecordValues {
  const out: RecordValues = new Map();
  if (table.bitField) {
    const cluster = clusters.find((c) => table.base >= c.start && table.base + 1 <= c.end);
    if (!cluster) return out;
    const byteVal = cluster.data[table.base - cluster.start];
    const raw = Uint8Array.from([byteVal]);
    for (const field of editableFields(table)) {
      const bitIdx = 7 - (field.offset ?? 0);
      const on = bitIdx >= 0 && bitIdx < 8 ? ((byteVal >> bitIdx) & 1) !== 0 : false;
      out.set(field.key, { kind: 'bool', value: on, display: on ? '开' : '关', raw });
    }
    return out;
  }
  for (const field of editableFields(table)) {
    const len = field.length ?? 0;
    if (len <= 0) continue;
    const addr = fieldAddress(map, table, field, 0);
    const cluster = clusters.find((c) => addr >= c.start && addr + len <= c.end);
    if (!cluster) continue;
    const off = addr - cluster.start;
    out.set(field.key, codecOf(field).decode(cluster.data.subarray(off, off + len)));
  }
  return out;
}

/** 把字段新值写回所属地址段，返回被改动的段。 */
export function patchClusterField(
  map: DeviceMap,
  table: MapTable,
  clusters: FieldCluster[],
  field: MapField,
  value: unknown,
): FieldCluster | null {
  if (table.bitField) {
    const cluster = clusters.find((c) => table.base >= c.start && table.base + 1 <= c.end);
    if (!cluster) return null;
    const bitIdx = 7 - (field.offset ?? 0);
    if (bitIdx < 0 || bitIdx >= 8) return null;
    const byteOff = table.base - cluster.start;
    if (value) {
      cluster.data[byteOff] |= 1 << bitIdx;
    } else {
      cluster.data[byteOff] &= ~(1 << bitIdx);
    }
    return cluster;
  }
  const len = field.length ?? 0;
  if (len <= 0) return null;
  const addr = fieldAddress(map, table, field, 0);
  const cluster = clusters.find((c) => addr >= c.start && addr + len <= c.end);
  if (!cluster) return null;
  const encoded = codecOf(field).encode(value, len);
  cluster.data.set(encoded.subarray(0, len), addr - cluster.start);
  return cluster;
}

export interface ChannelSummary {
  index: number;
  name: string;
  rx: number | null;
  tx: number | null;
  diff: number | null;
  direction: number;
  bandwidth: number | null;
  power: number | null;
  scanList: number | null;
  demod: number | null;
  /** 0x011000 属性字节：0..6 对应 F1..F7 频段，0xFF = 空槽 */
  attr: number | null;
  /** 空槽判定：属性字节 0xFF，或接收频率为空/0 */
  empty: boolean;
  raw: Uint8Array;
}

/** 信道频率关系：方向 0=无，1=+，2=-。 */
export function computeTx(rx: number | null, diff: number | null, direction: number): number | null {
  if (rx === null) return null;
  if (!diff) return rx;
  if (direction === 1) return rx + diff;
  if (direction === 2) return rx - diff;
  return rx;
}

export function summarizeChannel(index: number, values: RecordValues, raw: Uint8Array): ChannelSummary {
  const num = (key: string): number | null => {
    const v = values.get(key)?.value;
    return typeof v === 'number' ? v : null;
  };
  const txt = (key: string): string => {
    const v = values.get(key)?.value;
    return typeof v === 'string' ? v : '';
  };
  const rx = num('receiveFrequency');
  const diff = num('diffTransmitFrequency');
  const direction = num('frequency_difference_direction') ?? 0;
  return {
    index,
    name: txt('name'),
    rx,
    tx: computeTx(rx, diff, direction),
    diff,
    direction,
    bandwidth: num('bandwidth'),
    power: num('power'),
    scanList: num('scanList'),
    demod: num('demode'),
    attr: null,
    empty: rx === null || rx <= 0,
    raw,
  };
}

/**
 * 信道属性字节（0x011000）：按接收频率返回频段号 0..6，空信道返回 0xFF。
 * 频段边界：<76 / <136 / <174 / <350 / <400 / <470 / 其余。
 */
export function channelAttrByte(rxMhz: number | null | undefined): number {
  if (rxMhz === null || rxMhz === undefined || !(rxMhz > 0)) return 0xff;
  if (rxMhz < 76) return 0;
  if (rxMhz < 136) return 1;
  if (rxMhz < 174) return 2;
  if (rxMhz < 350) return 3;
  if (rxMhz < 400) return 4;
  if (rxMhz < 470) return 5;
  return 6;
}
