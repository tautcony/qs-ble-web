import { OPTIONAL_SERVICES, shortUuid, uuidOf, type GattProfile } from '../devices/profiles';
import { toHex } from '../protocol/bytes';
import type {
  DataHandler,
  GattCharacteristicInfo,
  RadioTransport,
  TransportInfo,
  VoidHandler,
  WriteProbeResult,
} from './types';
import { TransportError } from './types';

export interface BleOptions {
  profile: GattProfile;
  /** 设备名过滤（可选，Broadcast name 前缀） */
  namePrefix?: string;
  /** 显示全部设备 */
  acceptAll: boolean;
}

export const DEFAULT_BLE_OPTIONS: BleOptions = {
  profile: null as unknown as GattProfile,
  acceptAll: false,
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const BUSY_HINTS = ['busy', '201', 'gatt', 'not permitted', 'in progress'];

/** 连接建立到第一条业务帧之间的稳定期，对齐 App 的 300 ms（Duration@a51bd1）。 */
const CONNECT_SETTLE_MS = 300;

function shortOf(c: BluetoothRemoteGATTCharacteristic): number {
  const m = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(c.uuid);
  return m ? parseInt(m[1], 16) : -1;
}

function propsOf(c: BluetoothRemoteGATTCharacteristic): string[] {
  const p = c.properties;
  const out: string[] = [];
  if (p.read) out.push('read');
  if (p.write) out.push('write');
  if (p.writeWithoutResponse) out.push('writeNR');
  if (p.notify) out.push('notify');
  if (p.indicate) out.push('indicate');
  return out;
}

/** Web Bluetooth 传输层：连接、订阅通知、一帧一次带响应写（BUSY 重试）。 */
export class WebBluetoothTransport implements RadioTransport {
  readonly kind = 'ble' as const;
  private server: BluetoothRemoteGATTServer | null = null;
  private writeChar: BluetoothRemoteGATTCharacteristic | null = null;
  private notifyChar: BluetoothRemoteGATTCharacteristic | null = null;
  /** 服务内全部可写特征（按 profile 优先级排序），供探测使用 */
  private writable: BluetoothRemoteGATTCharacteristic[] = [];
  /** 已订阅通知的全部特征 */
  private subscribed: BluetoothRemoteGATTCharacteristic[] = [];
  private dataHandlers: DataHandler[] = [];
  private disconnectHandlers: VoidHandler[] = [];
  private infoValue: TransportInfo | null = null;
  private listeners = new Map<BluetoothRemoteGATTCharacteristic, (event: Event) => void>();
  /** 收到的字节计数，用于探测时判断"有没有回包" */
  private rxCount = 0;
  /** 退化服务时记录原因，交给 UI 提示 */
  private fallbackWarning: string | undefined;
  /** 服务内全部特征，供链路诊断读取 */
  private allChars: BluetoothRemoteGATTCharacteristic[] = [];

  private opts: BleOptions;

  constructor(opts: BleOptions) {
    this.opts = opts;
  }

  static isSupported(): boolean {
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  info(): TransportInfo | null {
    return this.infoValue;
  }

  onData(handler: DataHandler): void {
    this.dataHandlers.push(handler);
  }

  onDisconnect(handler: VoidHandler): void {
    this.disconnectHandlers.push(handler);
  }

  async connect(): Promise<TransportInfo> {
    if (!WebBluetoothTransport.isSupported()) {
      throw new TransportError(
        '当前浏览器不支持 Web Bluetooth。请使用桌面版 Chrome / Edge，并通过 https 或 localhost 访问。',
        'unsupported',
      );
    }

    const defaultFilters: BluetoothLEScanFilter[] = [
      { services: [uuidOf(this.opts.profile.service)] },
      { namePrefix: 'UV-' },
      { namePrefix: 'K8' },
      { namePrefix: 'QS' },
    ];
    const filters: BluetoothLEScanFilter[] = this.opts.namePrefix
      ? [{ namePrefix: this.opts.namePrefix }]
      : defaultFilters;
    const requestOptions: RequestDeviceOptions = this.opts.acceptAll
      ? { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES }
      : { filters, optionalServices: OPTIONAL_SERVICES };

    let device: BluetoothDevice;
    try {
      device = await navigator.bluetooth.requestDevice(requestOptions);
    } catch (err) {
      const name = (err as Error)?.name;
      if (name === 'NotFoundError') throw new TransportError('未选择设备或已取消', 'canceled');
      throw new TransportError(`请求设备失败：${(err as Error).message}`, 'io');
    }

    device.addEventListener('gattserverdisconnected', () => {
      this.infoValue = null;
      this.disconnectHandlers.forEach((h) => h());
    });

    if (!device.gatt) throw new TransportError('设备不支持 GATT', 'notFound');
    const server = await device.gatt.connect().catch((err) => {
      throw new TransportError(`连接 GATT 失败：${(err as Error).message}`, 'io');
    });
    this.server = server;

    const resolved = await this.resolveCharacteristics(server);
    const { service, writeChar, notifyChar, writable, subscribed, characters } = resolved;
    this.writeChar = writeChar;
    this.writable = writable;
    this.allChars = resolved.allChars;
    this.rxCount = 0;

    // App 会订阅 service 内所有可通知特征，这里保持一致：真机回包走哪个特征都能收到
    for (const char of subscribed) {
      const listener = (event: Event) => {
        const target = event.target as BluetoothRemoteGATTCharacteristic;
        const view = target.value;
        if (!view) return;
        this.rxCount += view.byteLength;
        const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
        this.dataHandlers.forEach((h) => h(bytes));
      };
      char.addEventListener('characteristicvaluechanged', listener);
      this.listeners.set(char, listener);
      try {
        await char.startNotifications();
      } catch (err) {
        // 单个特征失败不影响其它特征
        this.listeners.delete(char);
        char.removeEventListener('characteristicvaluechanged', listener);
        void err;
      }
    }
    this.notifyChar = notifyChar;
    this.subscribed = subscribed.filter((c) => this.listeners.has(c));

    if (!this.subscribed.length) {
      throw new TransportError('开启通知失败：没有任何可通知特征订阅成功', 'io');
    }

    this.infoValue = {
      deviceName: device.name ?? '(未命名设备)',
      serviceUuid: service.uuid,
      writeCharUuid: writeChar.uuid,
      notifyCharUuid: this.notifyChar?.uuid ?? this.subscribed[0].uuid,
      writeCharUuids: writable.map((c) => c.uuid),
      notifyCharUuids: this.subscribed.map((c) => c.uuid),
      characters,
      warning: this.fallbackWarning,
    };

    // App 在订阅完通知后固定等 300 ms（Duration@a51bd1 = 0x493e0 µs）才发握手，
    // 给模组留出从"连接建立"切到"数据通道就绪"的时间。太早发第一帧会被丢掉。
    await sleep(CONNECT_SETTLE_MS);
    return this.infoValue;
  }

  private async resolveCharacteristics(server: BluetoothRemoteGATTServer) {
    const preferred = this.opts.profile;
    const tried: string[] = [];
    // 1) 优先按 Profile 的 service 找
    if (preferred) {
      const service = await server.getPrimaryService(uuidOf(preferred.service)).catch(() => null);
      if (service) {
        const picked = await this.pickFromService(service, preferred);
        if (picked) return picked;
        tried.push(shortUuid(service.uuid));
      }
    }
    // 2) 退化为遍历所有主服务，找同时具备写和通知特征的服务
    const services = await server.getPrimaryServices().catch(() => []);
    const discovered: string[] = [];
    for (const service of services) {
      const chars = await service.getCharacteristics().catch(() => []);
      discovered.push(
        `${shortUuid(service.uuid)}${chars.length ? `(${chars.map((c) => shortUuid(c.uuid)).join('/')})` : ''}`,
      );
      const picked = await this.pickFromService(service, preferred ?? undefined);
      if (picked) {
        this.fallbackWarning = `未找到 Profile 指定的 service ${
          preferred ? `0x${preferred.service.toString(16).toUpperCase()}` : '—'
        }，已退化使用 ${shortUuid(service.uuid)}。服务列表：${discovered.join(' · ')}`;
        return picked;
      }
    }
    throw new TransportError(
      `未找到可用的写/通知特征${tried.length ? `（已试 ${tried.join(', ')}）` : ''}；发现的服务：${
        discovered.join(' · ') || '无'
      }`,
      'notFound',
    );
  }

  private async pickFromService(service: BluetoothRemoteGATTService, profile?: GattProfile) {
    const chars = await service.getCharacteristics().catch(() => []);
    if (!chars.length) return null;

    const writable = chars.filter((c) => c.properties.write || c.properties.writeWithoutResponse);
    const notifyable = chars.filter((c) => c.properties.notify || c.properties.indicate);
    if (!writable.length || !notifyable.length) return null;

    const order = (list: BluetoothRemoteGATTCharacteristic[], pref: number[] | undefined) => {
      if (!pref?.length) return list.slice();
      const ranked = list
        .filter((c) => pref.includes(shortOf(c)))
        .sort((a, b) => pref.indexOf(shortOf(a)) - pref.indexOf(shortOf(b)));
      const rest = list.filter((c) => !pref.includes(shortOf(c)));
      return [...ranked, ...rest];
    };

    // 写特征：按 profile 偏好排序后逐个试（profile 里 fff1 是死代码，故以 fff2/fff3 优先）
    const writeList = order(writable, profile?.writeFirst);
    const writeChar = writeList[0];
    // 通知特征：只用于展示主特征，实际会把 notifyable 全部订阅
    const notifyList = order(notifyable, profile?.notifyFirst);
    const notifyChar = notifyList[0];

    const characters: GattCharacteristicInfo[] = chars.map((c) => ({
      uuid: shortUuid(c.uuid),
      properties: propsOf(c),
    }));

    return {
      service,
      writeChar,
      notifyChar,
      writable: writeList,
      subscribed: notifyList,
      characters,
      allChars: chars,
    };
  }

  async write(bytes: Uint8Array): Promise<void> {
    const char = this.writeChar;
    if (!char || !this.server?.connected) {
      throw new TransportError('BLE 链路未连接', 'disconnected');
    }
    await this.writeFrame(char, bytes);
  }

  /** 切换写特征（探测命中后调用）。 */
  setWriteChar(uuid: string): void {
    const hit = this.writable.find((c) => c.uuid === uuid);
    if (hit) this.writeChar = hit;
  }

  /**
   * 逐个可写特征试发同一帧，返回每个候选"有没有回包"。
   * 第一个换来回包的特征会成为后续使用的写特征。
   */
  async probeWriteCandidates(frame: Uint8Array, perTryMs = 700): Promise<WriteProbeResult[]> {
    const results: WriteProbeResult[] = [];
    if (!this.server?.connected || !this.writable.length) return results;
    const original = this.writeChar;

    for (const cand of this.writable) {
      const before = this.rxCount;
      let error: string | undefined;
      try {
        await this.writeFrame(cand, frame);
      } catch (err) {
        error = (err as Error).message;
      }
      const deadline = Date.now() + perTryMs;
      while (Date.now() < deadline && this.rxCount === before) await sleep(25);
      const gotRx = this.rxCount > before;
      results.push({
        uuid: shortUuid(cand.uuid),
        ok: gotRx,
        rxBytes: this.rxCount - before,
        rxHex: '',
        error,
      });
      if (gotRx) {
        this.writeChar = cand;
        // 命中即停：回包可能是设备对我们这一帧的应答，继续试会把时序打乱
        break;
      }
    }

    if (!results.some((r) => r.ok)) this.writeChar = original;
    return results;
  }

  /** 写一帧：带响应写，BUSY 时退避重试。 */
  private async writeFrame(char: BluetoothRemoteGATTCharacteristic, frame: Uint8Array): Promise<void> {
    const payload = new Uint8Array(frame);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await char.writeValueWithResponse(payload);
        return;
      } catch (err) {
        this.lastWriteError = (err as Error)?.message ?? String(err);
        const text = `${(err as Error)?.name} ${(err as Error)?.message}`.toLowerCase();
        if (!BUSY_HINTS.some((h) => text.includes(h))) break;
        await sleep(20 * (attempt + 1));
      }
    }
    throw new TransportError(
      `写入失败（${shortUuid(char.uuid)}）：${this.lastWriteError ?? '未知错误'}`,
      'io',
    );
  }

  private lastWriteError: string | null = null;

  /** 链路诊断用：读一遍所有可读特征（App 从不读，这里只为确认链路是否活着）。 */
  async readChars(): Promise<{ uuid: string; hex?: string; error?: string }[]> {
    const out: { uuid: string; hex?: string; error?: string }[] = [];
    for (const c of this.allChars) {
      if (!c.properties.read) continue;
      try {
        const view = await c.readValue();
        out.push({
          uuid: shortUuid(c.uuid),
          hex: toHex(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), ' '),
        });
      } catch (err) {
        out.push({ uuid: shortUuid(c.uuid), error: (err as Error).message });
      }
    }
    return out;
  }

  async disconnect(): Promise<void> {
    try {
      for (const char of this.subscribed) {
        const listener = this.listeners.get(char);
        if (listener) char.removeEventListener('characteristicvaluechanged', listener);
        await char.stopNotifications().catch(() => undefined);
      }
      if (this.server?.connected) this.server.disconnect();
    } finally {
      this.listeners.clear();
      this.subscribed = [];
      this.writable = [];
      this.server = null;
      this.writeChar = null;
      this.notifyChar = null;
      this.infoValue = null;
    }
  }
}
