import { toHex } from './bytes';
import { FrameErrorCode, FrameStream, encodeFrame, type KFrame } from './frame';
import {
  buildConnectPayload,
  buildLocationSyncPayload,
  buildReadRequest,
  buildRebootPayload,
  buildWriteRequest,
  parseConnectResponse,
  parseReadResponse,
  parseWriteResponse,
  sessionCookieFromConnectPayload,
  CONNECT_RESPONSE_LENGTH,
  type HandshakeResult,
} from './messages';
import {
  describeType as describedType,
  OPCODES,
  READ_CHUNK_MAX,
  READ_RESPONSE_HEADER,
  WRITE_CHUNK_MAX,
  type ProtocolId,
} from './opcodes';
import type { RadioTransport } from '../transport/types';

export interface SessionOptions {
  /** 单帧响应等待。App 的 `request` 默认 timeout = Duration@a51c01 = 1000 ms */
  timeoutMs: number;
  /** 失败重发次数 */
  retries: number;
  /** 重发退避。App 每次写完后固定等 Duration@a51c81 = 150 ms 再取应答 */
  retryDelayMs: number;
}

export const DEFAULT_SESSION_OPTIONS: SessionOptions = {
  timeoutMs: 1000,
  retries: 2,
  retryDelayMs: 150,
};

export type LogDir = 'tx' | 'rx' | 'info' | 'error';
export type SessionLog = (
  dir: LogDir,
  message: string,
  detail?: { type?: number; hex?: string; size?: number },
) => void;

export class SessionError extends Error {
  readonly code: FrameErrorCode | 'aborted' | 'state';

  constructor(message: string, code: FrameErrorCode | 'aborted' | 'state' = 'state') {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

interface Pending {
  expectType: number;
  resolve: (frame: KFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  label: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 会话层：串行化请求、按消息号匹配应答、超时重发。
 * 对应 k8_session.dart 的 request(frame, expectedType, {expectedAddress, retries, timeout})。
 */
export class RadioSession {
  private stream = new FrameStream();
  private pending: Pending | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  /** 700/1300 握手载荷里的 magic，同时是后续读/写请求的会话 cookie。 */
  private sessionCookie: number | null = null;
  private disposed = false;
  handshakeResult: HandshakeResult | null = null;

  readonly transport: RadioTransport;
  readonly protocol: ProtocolId;
  private opts: SessionOptions;
  private log: SessionLog;

  constructor(
    transport: RadioTransport,
    protocol: ProtocolId,
    opts: SessionOptions,
    log: SessionLog,
  ) {
    this.transport = transport;
    this.protocol = protocol;
    this.opts = opts;
    this.log = log;
    transport.onData((chunk) => this.onChunk(chunk));
    transport.onDisconnect(() => {
      this.stream.reset();
      this.rejectPending(new SessionError('BLE 链路已断开', 'aborted'));
    });
  }

  get opcodes() {
    return OPCODES[this.protocol];
  }

  setOptions(opts: Partial<SessionOptions>): void {
    this.opts = { ...this.opts, ...opts };
  }

  private rejectPending(err: Error): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    const { reject } = this.pending;
    this.pending = null;
    reject(err);
  }

  private onChunk(chunk: Uint8Array): void {
    if (this.disposed) return;
    const { frames, errors, dropped } = this.stream.push(chunk);
    if (dropped && dropped.length) {
      this.log('error', `丢弃无法对齐的数据 ${dropped.length} B`, { hex: toHex(dropped, ' ') });
    }
    for (const err of errors) {
      this.log('error', `帧解析失败：${err.message}`, { hex: toHex(err.raw, ' ') });
    }
    for (const frame of frames) {
      this.log('rx', `收到 ${describedType(frame.type)}`, {
        type: frame.type,
        hex: toHex(frame.raw, ' '),
        size: frame.raw.length,
      });
      const pending = this.pending;
      if (pending && frame.type === pending.expectType) {
        clearTimeout(pending.timer);
        this.pending = null;
        pending.resolve(frame);
      } else if (pending) {
        this.log('info', `忽略非预期应答：期望 ${pending.expectType}，收到 ${frame.type}`);
      }
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private waitFor(expectType: number, label: string, timeoutMs: number): Promise<KFrame> {
    return new Promise<KFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(
          new SessionError(
            `等待 ${label} 超时（${timeoutMs} ms）：未收到消息号 ${expectType}`,
            FrameErrorCode.timeout,
          ),
        );
      }, timeoutMs);
      this.pending = { expectType, resolve, reject, timer, label };
    });
  }

  /** 发送一帧并等待指定应答；失败按 retries 重发。 */
  async request(
    type: number,
    payload: Uint8Array,
    expectType: number,
    overrides: Partial<SessionOptions> = {},
  ): Promise<KFrame> {
    if (this.disposed) throw new SessionError('会话已释放', 'state');
    const opts = { ...this.opts, ...overrides };
    return this.enqueue(async () => {
      const frame = encodeFrame(type, payload);
      const label = describedType(type);
      let lastError: Error | null = null;
      for (let attempt = 0; attempt <= opts.retries; attempt++) {
        if (attempt > 0) {
          this.log('info', `重试 ${attempt}/${opts.retries}：${label}`, { type });
          await sleep(opts.retryDelayMs);
        }
        this.log('tx', `发送 ${label}`, { type, hex: toHex(frame, ' '), size: frame.length });
        try {
          await this.transport.write(frame);
          return await this.waitFor(expectType, label, opts.timeoutMs);
        } catch (err) {
          lastError = err as Error;
          this.rejectPending(lastError);
          if ((err as SessionError).code === 'aborted') break;
        }
      }
      throw lastError ?? new SessionError(`${label} 失败`, FrameErrorCode.timeout);
    });
  }

  /** 握手：700/1300 → 701/1301，解析版本串与调试字段。 */
  async handshake(override?: Uint8Array): Promise<HandshakeResult> {
    const payload = buildConnectPayload({ override });
    // HCI：700 的 magicCode@0 会在随后每一条 707/709 的 cookie 字段原样出现。
    // 必须在发帧前记下，request 内部重试用的是同一载荷与同一 cookie。
    this.sessionCookie = sessionCookieFromConnectPayload(payload);
    const frame = await this.request(
      this.opcodes.connectReq,
      payload,
      this.opcodes.connectResp,
      // App 握手用的超时是 1 s（Duration@a51c01 = 0xF4240 µs），比普通单帧宽得多；
      // 重发次数直接用调用方给的 opts.retries —— App 的 request 默认 retries=0，
      // 这里若强改成 >=1，静默设备会白等一轮退避，还会把同一帧重复发给设备。
      { timeoutMs: Math.max(1000, this.opts.timeoutMs), retries: Math.max(0, this.opts.retries) },
    );
    if (frame.payload.length !== CONNECT_RESPONSE_LENGTH) {
      this.log(
        'info',
        `握手应答 ${frame.payload.length} B（预期 ${CONNECT_RESPONSE_LENGTH} B）`,
      );
    }
    const parsed = parseConnectResponse(frame.payload);
    this.handshakeResult = parsed;
    this.log(
      'info',
      `握手完成：载荷 ${frame.payload.length} B${parsed.version ? `，版本串 ${parsed.version}` : ''}`,
    );
    return parsed;
  }

  /** 下发定位同步（K8 700, type=1 → 701）。 */
  async sendLocation(lat: number, lon: number, altitudeMeters = 0): Promise<void> {
    if (this.protocol !== 'K8') {
      throw new SessionError('仅 K8 协议支持推送定位同步');
    }
    const cookie = this.requireSessionCookie();
    const payload = buildLocationSyncPayload(cookie, lat, lon, altitudeMeters);
    await this.request(this.opcodes.connectReq, payload, this.opcodes.connectResp, {
      timeoutMs: Math.max(1000, this.opts.timeoutMs),
      retries: Math.max(0, this.opts.retries),
    });
    this.log('info', `已推送定位：${lat.toFixed(5)}, ${lon.toFixed(5)} (${Math.round(altitudeMeters)} m)`);
  }

  /** 读一块（≤128 B）。 */
  async readBlock(addr: number, len: number): Promise<Uint8Array> {
    if (len <= 0 || len > READ_CHUNK_MAX) throw new SessionError(`读长度必须在 1..${READ_CHUNK_MAX}`);
    const payload = buildReadRequest(this.protocol, addr, len, this.requireSessionCookie());
    const frame = await this.request(this.opcodes.readReq, payload, this.opcodes.readResp);
    const parsed = parseReadResponse(this.protocol, frame.payload, addr);
    if (parsed.truncated) {
      this.log(
        'info',
        `读应答声明 ${parsed.len} B，实际只有 ${frame.payload.length - READ_RESPONSE_HEADER[this.protocol]} B`,
      );
    }
    if (parsed.data.length < len) {
      this.log('info', `读回数据短于请求：请求 ${len} B，实际 ${parsed.data.length} B`);
    }
    return parsed.data;
  }

  /** 写一块（≤128 B）。 */
  async writeBlock(addr: number, data: Uint8Array, flag?: number): Promise<void> {
    if (data.length <= 0 || data.length > WRITE_CHUNK_MAX) {
      throw new SessionError(`写长度必须在 1..${WRITE_CHUNK_MAX}`);
    }
    const payload = buildWriteRequest(this.protocol, addr, data, flag, this.requireSessionCookie());
    const frame = await this.request(this.opcodes.writeReq, payload, this.opcodes.writeResp);
    const parsed = parseWriteResponse(this.protocol, frame.payload);
    if (parsed.addr !== addr) {
      // App 对地址不符直接抛异常（K8: "K8 write response address mismatch"）
      throw new SessionError(
        `写应答地址不符：请求 0x${addr.toString(16).toUpperCase()}，应答 0x${parsed.addr
          .toString(16)
          .toUpperCase()}`,
        FrameErrorCode.invalidPayloadLength,
      );
    }
  }

  /** 连续读，自动按 128 B 切片。 */
  async readRange(addr: number, length: number, onProgress?: (done: number, total: number) => void): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const chunk = Math.min(READ_CHUNK_MAX, length - done);
      const data = await this.readBlock(addr + done, chunk);
      out.set(data.subarray(0, Math.min(data.length, length - done)), done);
      done += chunk;
      onProgress?.(Math.min(done, length), length);
    }
    return out;
  }

  /** 连续写，自动按 128 B 切片。 */
  async writeRange(addr: number, data: Uint8Array, onProgress?: (done: number, total: number) => void): Promise<void> {
    let done = 0;
    while (done < data.length) {
      const chunk = Math.min(WRITE_CHUNK_MAX, data.length - done);
      await this.writeBlock(addr + done, data.subarray(done, done + chunk));
      done += chunk;
      onProgress?.(done, data.length);
    }
  }

  /** 重启：真机不回包且会断开，这里只发送不等应答。 */
  async reboot(): Promise<void> {
    const frame = encodeFrame(this.opcodes.reboot, buildRebootPayload());
    this.log('tx', '发送 重启', { type: this.opcodes.reboot, hex: toHex(frame, ' ') });
    await this.transport.write(frame);
    await sleep(100);
  }

  /** 透传任意帧（原始控制台用）。 */
  async sendRaw(bytes: Uint8Array, expectType?: number, timeoutMs?: number): Promise<KFrame | null> {
    if (expectType === undefined) {
      await this.transport.write(bytes);
      return null;
    }
    return this.enqueue(async () => {
      this.log('tx', '发送原始数据', { hex: toHex(bytes, ' '), size: bytes.length });
      await this.transport.write(bytes);
      return this.waitFor(expectType, '原始请求', timeoutMs ?? Math.max(500, this.opts.timeoutMs));
    });
  }

  /**
   * 请求 cookie 必须等于握手时发出的 magic。
   */
  private requireSessionCookie(): number {
    if (this.sessionCookie === null || !this.handshakeResult) {
      throw new SessionError('握手尚未完成，无法确定会话 cookie', 'state');
    }
    return this.sessionCookie;
  }

  dispose(): void {
    this.disposed = true;
    this.rejectPending(new SessionError('会话已释放', 'state'));
    this.stream.reset();
  }
}

export { FrameErrorCode };
