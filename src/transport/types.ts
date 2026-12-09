export interface GattCharacteristicInfo {
  uuid: string;
  /** 属性标记：read / write / writeNR / notify / indicate */
  properties: string[];
}

export interface TransportInfo {
  deviceName: string;
  serviceUuid: string | null;
  writeCharUuid: string | null;
  notifyCharUuid: string | null;
  /** 服务内全部可写特征（探测用，按优先级排序） */
  writeCharUuids?: string[];
  /** 服务内全部已订阅通知的特征（App 会全订，我们照做） */
  notifyCharUuids?: string[];
  /** 服务内全部特征与属性，用于链路诊断 */
  characters?: GattCharacteristicInfo[];
  /** 非致命但要提醒用户的情况（例如没找到 Profile 指定的 service） */
  warning?: string;
}

export interface WriteProbeResult {
  uuid: string;
  /** 是否收到任意回包 */
  ok: boolean;
  rxBytes: number;
  rxHex: string;
  error?: string;
}

export type DataHandler = (chunk: Uint8Array) => void;
export type VoidHandler = () => void;

export interface RadioTransport {
  readonly kind: 'ble' | 'mock';
  connect(): Promise<TransportInfo>;
  disconnect(): Promise<void>;
  /** 一次写入完整帧 */
  write(bytes: Uint8Array): Promise<void>;
  onData(handler: DataHandler): void;
  onDisconnect(handler: VoidHandler): void;
  info(): TransportInfo | null;
  /** BLE 专用：逐个可写特征试发同一帧，看哪个能换来回包 */
  probeWriteCandidates?(frame: Uint8Array, perTryMs?: number): Promise<WriteProbeResult[]>;
  /** BLE 专用：切到探测命中的写特征 */
  setWriteChar?(uuid: string): void;
  /** BLE 专用：读一遍所有可读特征，用于链路诊断（App 从不读，纯属自检手段） */
  readChars?(): Promise<{ uuid: string; hex?: string; error?: string }[]>;
}

/** 与服务端一致的错误语义，便于 UI 判别。 */
export class TransportError extends Error {
  readonly code: 'unsupported' | 'canceled' | 'notFound' | 'busy' | 'disconnected' | 'io';

  constructor(
    message: string,
    code: 'unsupported' | 'canceled' | 'notFound' | 'busy' | 'disconnected' | 'io',
  ) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
  }
}
