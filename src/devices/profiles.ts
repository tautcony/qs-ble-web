import type { ProtocolId } from '../protocol/opcodes';

/** ble_gatt_profile.dart 里写死的三套 Profile。
 *
 * Guid 字段依次是 service=ff12、fff2、fff3；fff1 只作兜底候选。
 */
export interface GattProfile {
  id: ProtocolId | 'UV5';
  label: string;
  service: number;
  /** 写特征候选顺序（fff2 / fff3 优先） */
  writeFirst: number[];
  /** 通知特征候选顺序（实际会把服务内所有可通知特征全部订阅） */
  notifyFirst: number[];
}

export const GATT_PROFILES: GattProfile[] = [
  {
    id: 'K8',
    label: 'K8（UV-K10 Pro）',
    service: 0xff12,
    writeFirst: [0xfff2, 0xfff3, 0xfff1],
    notifyFirst: [0xfff2, 0xfff3, 0xfff1],
  },
  {
    id: 'K82',
    label: 'K82',
    service: 0xff12,
    writeFirst: [0xfff2, 0xfff3, 0xfff1],
    notifyFirst: [0xfff2, 0xfff3, 0xfff1],
  },
  {
    id: 'UV5',
    label: 'UV5',
    service: 0xffe0,
    writeFirst: [0xffe1, 0xffe3, 0xffe2],
    notifyFirst: [0xffe2, 0xffe1, 0xffe3],
  },
];

/** Web Bluetooth 里需要显式声明的可选服务，否则 getPrimaryService 会被拒。 */
export const OPTIONAL_SERVICES = [
  0xff12, 0xffe0, 0xffe1, 0xffe2, 0xffe3, 0xfff0, 0xfff1, 0xfff2, 0xfff3,
  0x1800, 0x1801, 0x180a,
].map((s) => `0000${s.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`);

export function uuidOf(short: number): string {
  return `0000${short.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
}

/** 把完整 UUID 压缩成 4 位短 UUID，便于日志阅读。 */
export function shortUuid(uuid: string): string {
  const m = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(uuid);
  return m ? `0x${m[1].toUpperCase()}` : uuid;
}

export const CCCD_UUID = uuidOf(0x2902);
