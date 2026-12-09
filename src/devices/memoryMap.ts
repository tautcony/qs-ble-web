/**
 * UV-K10 Pro 外置 Flash（PY25Q16，2 MB）地址表与只读区。
 *
 * 地址取自官方 K8.json 各表 addr 与 v8.02.16 固件存储布局。
 *
 * 只读区（写路径拦截，读路径放行）：
 *   0x020000–0x021000  出厂校准扇区（4 KiB）
 *   0x0A0000–0x0A6000  Si4732 固件补丁
 *   0x1FF000 以上      设备信息区（序列号 / BLE 绑定信息）
 */
export const FLASH = {
  /** 整片容量 2 MB */
  totalSize: 0x200000,
  /** 原厂 0x02C3 可读范围上限（2,093,056 B） */
  readableSize: 0x1ff000,
  /** 单次读写上限 */
  chunk: 128,
  channelsBase: 0x000000,
  vfoRecordsBase: 0x010000,
  channelAttrBase: 0x011000,
  settingsBase: 0x013000,
  vfoStateBase: 0x015000,
  aprsConfigBase: 0x01e000,
  calibrationBase: 0x020000,
  calibrationSize: 0x1000,
  si4732PatchBase: 0x0a0000,
  si4732PatchSize: 0x6000,
  deviceInfoBase: 0x1ff000,
} as const;

export interface AddressRegion {
  start: number;
  /** 不含 */
  end: number;
  label: string;
}

/** 写入拦截区。 */
export const PROTECTED_REGIONS: AddressRegion[] = [
  { start: FLASH.calibrationBase, end: FLASH.calibrationBase + FLASH.calibrationSize, label: '出厂校准区' },
  { start: FLASH.si4732PatchBase, end: FLASH.si4732PatchBase + FLASH.si4732PatchSize, label: 'Si4732 固件补丁区' },
  { start: FLASH.deviceInfoBase, end: FLASH.totalSize, label: '设备信息区' },
];

/**
 * 运行时状态区：0x015000 为 A/B 屏当前槽位（aSegmentDisplay / bSegmentDisplay）。
 * 参数设置页按只读处理；整片备份与调试台可读写。
 */
export const RUNTIME_STATE_REGIONS: AddressRegion[] = [
  { start: FLASH.vfoStateBase, end: FLASH.vfoStateBase + 0x10, label: 'A/B 屏实时槽位' },
];

function overlaps(region: AddressRegion, start: number, end: number): boolean {
  return start < region.end && end > region.start;
}

function find(regions: AddressRegion[], start: number, length: number): AddressRegion | null {
  if (length <= 0) return null;
  const end = start + length;
  return regions.find((r) => overlaps(r, start, end)) ?? null;
}

/** 返回与 [start, start+length) 相交的保护区；无交集返回 null。 */
export function protectedRegionFor(start: number, length: number): AddressRegion | null {
  return find(PROTECTED_REGIONS, start, length);
}

/** 返回与 [start, start+length) 相交的运行时状态区；无交集返回 null。 */
export function runtimeStateRegionFor(start: number, length: number): AddressRegion | null {
  return find(RUNTIME_STATE_REGIONS, start, length);
}

const hex = (v: number): string => `0x${v.toString(16).toUpperCase().padStart(6, '0')}`;

export function describeRegion(region: AddressRegion): string {
  return `${region.label}（${hex(region.start)}–${hex(region.end)}）`;
}
