import K8_JSON from '../assets/maps/K8.json';
import K82_JSON from '../assets/maps/K82.json';

/**
 * 把 App 内置的 assets/{K8,K82}.json（参数表描述）解析成可用的内存模型。
 *
 * 寻址规则（对应 map JSON 的语义）：
 *   标量/字符串:  绝对地址 = field.addr ?? table.addr + index * byteSize + field.offset
 *   列表/信道:    绝对地址 = table.addr + index * byteSize + field.offset
 *   最终地址 = 绝对地址 + addOffset（K8/K82 为 0，UV5 为 0x300000）
 */

export interface MapField {
  key: string;
  name: string;
  type: string;
  length: number | null;
  offset: number | null;
  addr: number | null;
  readFormat?: string;
  writeFormat?: string;
  optionKey?: string;
  hidden: boolean;
  tableType?: string;
  maxLength?: number;
  defaultValue?: unknown;
  children: MapField[];
}

export interface MapFlag {
  addr: number;
  /** 标志区总长度（= 记录条数，每条 1 字节） */
  length: number;
  offset: number;
  /** JSON 里 ignoreFlagWrite: true 时只读标志、不回写 */
  ignoreWrite: boolean;
}

export interface MapTable {
  key: string;
  name: string;
  kind: 'list' | 'struct';
  addr: number | null;
  /**
   * 解析后的记录基址（已含 addOffset）。
   * struct 表很多在 JSON 里 addr 写 0x0，真实基址藏在各字段的 addr 上
   * （如 general_settings 全在 0x13000），因此这里取所有字段地址的最小值。
   */
  base: number;
  byteSize: number;
  maxCount: number;
  fields: MapField[];
  /** 扁平化后的全部字段（含嵌套） */
  flatFields: MapField[];
  flag?: MapFlag;
  groupName?: string;
  /** 1 字节 8 位掩码表（如 filter_setting），子字段 offset 为 0..7 位偏移 */
  bitField?: boolean;
}

export interface MapGroup {
  name: string;
  tableKeys: string[];
}

export interface EnumOption {
  label: string;
  value: number;
}

export interface DeviceMap {
  model: string;
  addOffset: number;
  tables: Map<string, MapTable>;
  tableOrder: string[];
  groups: MapGroup[];
  enums: Record<string, EnumOption[]>;
}

function toInt(v: unknown, fallback = 0): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return fallback;
    return s.toLowerCase().startsWith('0x') ? parseInt(s, 16) : parseInt(s, 10);
  }
  return fallback;
}

function normalizeField(raw: any): MapField {
  const children: MapField[] = Array.isArray(raw.fields) ? raw.fields.map(normalizeField) : [];
  return {
    key: String(raw.key ?? raw.name ?? ''),
    name: String(raw.name ?? raw.key ?? ''),
    type: String(raw.type ?? 'int'),
    length: raw.length === undefined || raw.length === null ? null : toInt(raw.length, 0),
    offset: raw.offset === undefined || raw.offset === null ? null : toInt(raw.offset, 0),
    addr: raw.addr === undefined || raw.addr === null ? null : toInt(raw.addr, 0),
    readFormat: raw.valueReadFormat,
    writeFormat: raw.valueWriteFormat,
    optionKey: raw.optionKey,
    hidden: Boolean(raw.hidden),
    tableType: raw.tableType,
    maxLength: raw.maxLength === undefined ? undefined : toInt(raw.maxLength),
    defaultValue: raw.defaultValue,
    children,
  };
}

function flatten(fields: MapField[]): MapField[] {
  const out: MapField[] = [];
  for (const f of fields) {
    out.push(f);
    if (f.children.length) out.push(...flatten(f.children));
  }
  return out;
}

function normalizeEnums(raw: any): Record<string, EnumOption[]> {
  const out: Record<string, EnumOption[]> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, list] of Object.entries<any>(raw)) {
    if (!Array.isArray(list)) continue;
    out[key] = list.map((item: any, index: number) => ({
      label: String(item?.name ?? item?.label ?? index),
      value: item?.value !== undefined ? toInt(item.value) : index,
    }));
  }
  return out;
}

function buildMap(raw: any, model: string): DeviceMap {
  const tables = new Map<string, MapTable>();
  const tableOrder: string[] = [];
  const addOffset = toInt(raw.addOffset, 0);
  const rawTables = raw.table ?? {};
  for (const [key, value] of Object.entries<any>(rawTables)) {
    const fields: MapField[] = Array.isArray(value.fields) ? value.fields.map(normalizeField) : [];
    const byteSize = toInt(value.byteSize, 0);
    if (value.type === 'band' && fields.length === 0 && byteSize > 0) {
      fields.push({
        key: 'band_data',
        name: String(value.name ?? '频段数据'),
        type: 'buffer',
        length: byteSize,
        offset: 0,
        addr: null,
        hidden: false,
        children: [],
      });
    }
    const kind: 'list' | 'struct' = value.type === 'list' && value.byteSize ? 'list' : 'struct';
    const bitField = value.type === 'object' && toInt(value.bitSize, 0) === 8 && byteSize === 1;
    const table: MapTable = {
      key,
      name: String(value.name ?? key),
      kind,
      addr: value.addr === undefined ? null : toInt(value.addr, 0),
      base: 0,
      byteSize,
      maxCount: toInt(value.maxCount, 1),
      fields,
      flatFields: flatten(fields),
      bitField,
    };
    if (value.flag && value.flag.addr !== undefined) {
      table.flag = {
        addr: toInt(value.flag.addr, 0),
        length: toInt(value.flag.length, 0),
        offset: toInt(value.flag.offset, 0),
        ignoreWrite: Boolean(value.flag.ignoreFlagWrite),
      };
    }
    tables.set(key, table);
    tableOrder.push(key);
  }

  // 计算每张表的真实基址
  for (const table of tables.values()) {
    if (table.kind === 'list') {
      table.base = (table.addr ?? 0) + addOffset;
      continue;
    }
    let min = Number.MAX_SAFE_INTEGER;
    for (const field of table.flatFields) {
      if (field.addr === null) continue;
      min = Math.min(min, field.addr + (field.offset ?? 0));
    }
    table.base =
      min === Number.MAX_SAFE_INTEGER ? (table.addr ?? 0) + addOffset : min + addOffset;
  }

  const groups: MapGroup[] = Array.isArray(raw.groups)
    ? raw.groups.map((g: any) => ({
        name: String(g.name ?? ''),
        tableKeys: Array.isArray(g.list) ? g.list.map(String) : [],
      }))
    : [];
  for (const g of groups) {
    for (const key of g.tableKeys) {
      const t = tables.get(key);
      if (t) t.groupName = g.name;
    }
  }

  return {
    model,
    addOffset,
    tables,
    tableOrder,
    groups,
    enums: normalizeEnums(raw.enums),
  };
}

export const DEVICE_MAPS: Record<'K8' | 'K82', DeviceMap> = {
  K8: buildMap(K8_JSON, 'K8'),
  K82: buildMap(K82_JSON, 'K82'),
};

export function getMap(protocol: 'K8' | 'K82'): DeviceMap {
  return DEVICE_MAPS[protocol];
}

/** 表内某条记录的绝对起始地址（list 表按 index 步进）。 */
export function recordBase(_map: DeviceMap, table: MapTable, index = 0): number {
  return table.kind === 'list' ? table.base + index * table.byteSize : table.base;
}

/** 字段的绝对地址：自带 addr 的按 addr + offset，否则按基址 + offset。 */
export function fieldAddress(map: DeviceMap, table: MapTable, field: MapField, index = 0): number {
  if (field.addr !== null) return field.addr + (field.offset ?? 0) + map.addOffset;
  return recordBase(map, table, index) + (field.offset ?? 0);
}

/** 字段在记录内的偏移（相对 recordBase）。 */
export function fieldOffset(map: DeviceMap, table: MapTable, field: MapField, index = 0): number {
  return fieldAddress(map, table, field, index) - recordBase(map, table, index);
}

export interface TableSpan {
  start: number;
  end: number;
  length: number;
}

/** 列表表的单条记录长度（如信道 64 B）。 */
export function recordLength(table: MapTable): number {
  return table.byteSize || tableSpanByteSizeFallback(table);
}

/** 记录对应的标志字节地址：flag.addr + flag.offset + index，每条 1 字节。 */
export function flagByteAddress(map: DeviceMap, table: MapTable, index = 0): number | null {
  if (!table.flag) return null;
  return table.flag.addr + table.flag.offset + index + map.addOffset;
}

function tableSpanByteSizeFallback(table: MapTable): number {
  let max = 0;
  for (const f of table.flatFields) {
    if (f.offset !== null && f.length) max = Math.max(max, f.offset + f.length);
  }
  return max;
}

/** 可编辑字段：排除 empty / hidden 之外的展示字段。 */
export function editableFields(table: MapTable): MapField[] {
  return table.flatFields.filter(
    (f) => f.type !== 'empty' && f.length !== null && f.length > 0 && !f.children.length,
  );
}

/**
 * 字段实际占用的连续地址段，按地址排序后合并相邻或重叠的部分。
 * 参数表的字段可能落在不同区块（如开机设置横跨 0x13000 / 0x14000 / 0x15000 / 0x17000），
 * 读写时逐段进行，不跨越中间的空洞。
 */
export function tableClusters(map: DeviceMap, table: MapTable): TableSpan[] {
  if (table.bitField) {
    return table.base > 0 && table.byteSize > 0
      ? [{ start: table.base, end: table.base + table.byteSize, length: table.byteSize }]
      : [];
  }
  const spans: TableSpan[] = [];
  for (const field of editableFields(table)) {
    const len = field.length ?? 0;
    if (len <= 0) continue;
    const start = fieldAddress(map, table, field, 0);
    if (start < 0) continue;
    spans.push({ start, end: start + len, length: len });
  }
  spans.sort((a, b) => a.start - b.start);
  const out: TableSpan[] = [];
  for (const span of spans) {
    const last = out[out.length - 1];
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
      last.length = last.end - last.start;
    } else {
      out.push({ ...span });
    }
  }
  return out;
}

export function enumOptions(map: DeviceMap, field: MapField): EnumOption[] | null {
  if (!field.optionKey) return null;
  const opts = map.enums[field.optionKey];
  return opts && opts.length ? opts : null;
}
