import { enumOptions, editableFields, flagByteAddress, recordLength, tableClusters, type DeviceMap, type MapField, type MapTable } from './mapModel';
import { decodeClusters, decodeRecord, summarizeChannel, type FieldCluster } from './records';

/** 一段从设备读回的连续 Flash 数据。 */
export interface FlashDump {
  start: number;
  data: Uint8Array;
}

export function dumpSlice(dump: FlashDump, start: number, length: number): Uint8Array | null {
  const off = start - dump.start;
  if (off < 0 || length <= 0 || off + length > dump.data.length) return null;
  return dump.data.subarray(off, off + length);
}

const BAND_LABELS = ['F1（<76 MHz）', 'F2（76–136）', 'F3（136–174）', 'F4（174–350）', 'F5（350–400）', 'F6（400–470）', 'F7（>470）'];

function bandLabel(attr: number | null): string {
  if (attr === null) return '—';
  if (attr === 0xff) return '空槽';
  return BAND_LABELS[attr] ?? `0x${attr.toString(16).toUpperCase()}`;
}

function enumText(map: DeviceMap, field: MapField | undefined, value: unknown): string {
  if (!field || typeof value !== 'number') return value === undefined || value === null ? '' : String(value);
  const opts = enumOptions(map, field);
  return opts?.find((o) => o.value === value)?.label ?? String(value);
}

export interface ChannelRow {
  index: number;
  name: string;
  rx: number | null;
  tx: number | null;
  diff: number | null;
  direction: string;
  bandwidth: string;
  power: string;
  demod: string;
  rxCtcss: number;
  txCtcss: number;
  scanList: number | null;
  attr: number | null;
  empty: boolean;
}

/** 解出备份中的全部信道：记录区 + 0x011000 属性字节。 */
export function channelsFromDump(map: DeviceMap, dump: FlashDump, limit?: number): ChannelRow[] {
  const table = map.tables.get('channel_list');
  if (!table) return [];
  const size = recordLength(table);
  const count = Math.min(limit ?? table.maxCount, Math.floor((dump.data.length - (table.base - dump.start)) / size));
  const byKey = new Map(editableFields(table).map((f) => [f.key, f]));
  const rows: ChannelRow[] = [];
  for (let i = 0; i < count; i++) {
    const rec = dumpSlice(dump, table.base + i * size, size);
    if (!rec) break;
    const values = decodeRecord(map, table, rec, i);
    const summary = summarizeChannel(i, values, rec);
    const num = (key: string): number => {
      const v = values.get(key)?.value;
      return typeof v === 'number' ? v : 0;
    };
    const flagAddr = flagByteAddress(map, table, i);
    const attr = table.flag && flagAddr !== null ? (dumpSlice(dump, flagAddr, 1)?.[0] ?? null) : null;
    const empty = summary.empty || attr === 0xff;
    rows.push({
      index: i,
      name: summary.name,
      rx: summary.rx,
      tx: summary.tx,
      diff: summary.diff,
      direction: enumText(map, byKey.get('frequency_difference_direction'), summary.direction),
      bandwidth: enumText(map, byKey.get('bandwidth'), summary.bandwidth),
      power: enumText(map, byKey.get('power'), summary.power),
      demod: enumText(map, byKey.get('demode'), summary.demod),
      rxCtcss: num('receive_subAudibleValue'),
      txCtcss: num('launchSimulatedSubAudibleValue'),
      scanList: summary.scanList,
      attr,
      empty,
    });
  }
  return rows;
}

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const freqText = (v: number | null): string => (v === null || v <= 0 ? '' : v.toFixed(5));

/** 信道 CSV，仅导出非空槽位。 */
export function channelsToCsv(rows: ChannelRow[]): string {
  const header = [
    'CH',
    '名称',
    '接收频率MHz',
    '发射频率MHz',
    '差频MHz',
    '差频方向',
    '带宽',
    '功率',
    '解调',
    '接收亚音Hz',
    '发射亚音Hz',
    '扫描表',
    '频段属性',
  ];
  const lines = [header.join(',')];
  for (const r of rows) {
    if (r.empty) continue;
    lines.push(
      [
        r.index + 1,
        csvCell(r.name),
        freqText(r.rx),
        freqText(r.tx),
        freqText(r.diff),
        csvCell(r.direction),
        csvCell(r.bandwidth),
        csvCell(r.power),
        csvCell(r.demod),
        r.rxCtcss ? (r.rxCtcss / 10).toFixed(1) : '',
        r.txCtcss ? (r.txCtcss / 10).toFixed(1) : '',
        r.scanList ?? '',
        csvCell(bandLabel(r.attr)),
      ].join(','),
    );
  }
  return lines.join('\n');
}

/** 参数表序列化：按 map 逐段解码为 key → value。 */
export function settingsFromDump(map: DeviceMap, dump: FlashDump): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const key of map.tableOrder) {
    const table: MapTable | undefined = map.tables.get(key);
    if (!table || table.kind !== 'struct') continue;
    const spans = tableClusters(map, table);
    if (!spans.length) continue;
    const clusters: FieldCluster[] = [];
    let complete = true;
    for (const span of spans) {
      const data = dumpSlice(dump, span.start, span.length);
      if (!data) {
        complete = false;
        break;
      }
      clusters.push({ ...span, data: data.slice() });
    }
    if (!complete) continue;
    const decoded = decodeClusters(map, table, clusters);
    const obj: Record<string, unknown> = {};
    for (const [fieldKey, value] of decoded) obj[fieldKey] = value.value;
    out[key] = obj;
  }
  return out;
}

export interface BackupMeta {
  format: string;
  version: number;
  model: string;
  firmware: string;
  exportedAt: string;
  range: { start: string; length: number };
  sha256: string;
  device?: string;
}

export function buildBackupJson(
  map: DeviceMap,
  dump: FlashDump,
  meta: Omit<BackupMeta, 'format' | 'version' | 'range' | 'model'>,
): string {
  const payload = {
    format: 'uvk10-web-backup',
    version: 1,
    model: map.model,
    ...meta,
    range: { start: `0x${dump.start.toString(16).toUpperCase().padStart(6, '0')}`, length: dump.data.length },
    channels: channelsFromDump(map, dump),
    settings: settingsFromDump(map, dump),
  };
  return JSON.stringify(payload, null, 2);
}

/** 非空槽位数。 */
export function countActive(rows: ChannelRow[]): number {
  return rows.reduce((n, r) => n + (r.empty ? 0 : 1), 0);
}
