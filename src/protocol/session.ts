import { toHex } from './bytes';
import { decodeFrame, FrameErrorCode, FrameStream, encodeFrame, type KFrame } from './frame';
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
  forbiddenOpcodeReason,
  OPCODES,
  READ_CHUNK_MAX,
  WRITE_CHUNK_MAX,
  type ProtocolId,
} from './opcodes';
import { describeRegion, protectedRegionFor } from '../devices/memoryMap';
import type { RadioTransport } from '../transport/types';

export interface SessionOptions {
  /** 单帧超时下限；实际超时按操作类型取 max(下限, 读 2.5 s / 写 3 s / 握手 3.5 s) */
  timeoutMs: number;
  /** 握手/定位/原始帧的重发次数；读写按块重试 3 次 */
  retries: number;
  /** 重发退避 */
  retryDelayMs: number;
}

export const DEFAULT_SESSION_OPTIONS: SessionOptions = {
  timeoutMs: 2500,
  retries: 2,
  retryDelayMs: 150,
};

/** 各操作类型的超时下限。 */
const OP_TIMEOUT_FLOOR = {
  read: 2500,
  write: 3000,
  handshake: 3500,
} as const;

/** 单块读写尝试次数：应答校验不通过时重发同一帧。 */
const BLOCK_ATTEMPTS = 3;

/** 可取消令牌。 */
export interface CancelSignal {
  aborted: boolean;
}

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

  /** 某类操作的超时：取设置下限与固定下限的较大值。 */
  private timeoutFor(kind: keyof typeof OP_TIMEOUT_FLOOR): number {
    return Math.max(OP_TIMEOUT_FLOOR[kind], this.opts.timeoutMs);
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
      // 设备主动推送的 APRS 收包（0x02E1）：无对应请求，单独记一条上报日志
      if (this.opcodes.aprsReport === frame.type) {
        this.log('info', `APRS 主动上报：${frame.payload.length} B`, {
          type: frame.type,
          hex: toHex(frame.payload, ' '),
          size: frame.payload.length,
        });
        continue;
      }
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
      // 握手超时 3.5 s；重发次数由调用方控制（首次探测传 retries=0 只发一帧）
      { timeoutMs: this.timeoutFor('handshake'), retries: Math.max(0, this.opts.retries) },
    );
    // 版本串位于载荷 0..15，应答不足 8 B 按失败处理
    if (frame.payload.length < 8) {
      throw new SessionError(
        `握手应答只有 ${frame.payload.length} B，不足以解析版本串（预期 ${CONNECT_RESPONSE_LENGTH} B）`,
        FrameErrorCode.invalidPayloadLength,
      );
    }
    if (frame.payload.length !== CONNECT_RESPONSE_LENGTH) {
      this.log(
        'info',
        `握手应答 ${frame.payload.length} B（预期 ${CONNECT_RESPONSE_LENGTH} B），按可用字段解析`,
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
      timeoutMs: this.timeoutFor('handshake'),
      retries: Math.max(0, this.opts.retries),
    });
    this.log('info', `已推送定位：${lat.toFixed(5)}, ${lon.toFixed(5)} (${Math.round(altitudeMeters)} m)`);
  }

  /**
   * 读一块（≤128 B），校验应答的地址、声明长度与实际字节数；
   * 任一项不符则重发同一帧，最多 BLOCK_ATTEMPTS 次，仍失败则抛错。
   */
  async readBlock(addr: number, len: number, signal?: CancelSignal): Promise<Uint8Array> {
    if (len <= 0 || len > READ_CHUNK_MAX) throw new SessionError(`读长度必须在 1..${READ_CHUNK_MAX}`);
    const payload = buildReadRequest(this.protocol, addr, len, this.requireSessionCookie());
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= BLOCK_ATTEMPTS; attempt++) {
      if (signal?.aborted) throw new SessionError('读取已取消', 'aborted');
      if (attempt > 1) await sleep(this.opts.retryDelayMs);
      try {
        const frame = await this.request(this.opcodes.readReq, payload, this.opcodes.readResp, {
          retries: 0,
          timeoutMs: this.timeoutFor('read'),
        });
        return this.validatedReadData(frame.payload, addr, len);
      } catch (err) {
        lastError = err as Error;
        if ((err as SessionError).code === 'aborted') throw err;
        if (attempt < BLOCK_ATTEMPTS) {
          this.log(
            'info',
            `读 0x${addr.toString(16).toUpperCase()} 第 ${attempt} 次失败：${(err as Error).message}，重试`,
          );
        }
      }
    }
    throw lastError ?? new SessionError(`读 0x${addr.toString(16)} 失败`, FrameErrorCode.timeout);
  }

  private validatedReadData(payload: Uint8Array, addr: number, len: number): Uint8Array {
    const parsed = parseReadResponse(this.protocol, payload);
    if (parsed.addr !== addr) {
      throw new SessionError(
        `读应答地址不符：请求 0x${addr.toString(16).toUpperCase()}，应答 0x${parsed.addr
          .toString(16)
          .toUpperCase()}`,
        FrameErrorCode.invalidPayloadLength,
      );
    }
    if (parsed.len !== len) {
      throw new SessionError(
        `读应答长度不符：请求 ${len} B，应答声明 ${parsed.len} B`,
        FrameErrorCode.invalidPayloadLength,
      );
    }
    if (parsed.data.length < len) {
      throw new SessionError(
        `读应答数据不足：请求 ${len} B，实际 ${parsed.data.length} B`,
        FrameErrorCode.invalidPayloadLength,
      );
    }
    return parsed.data.slice(0, len);
  }

  /**
   * 写一块（≤128 B）。发送前检查只读区，应答地址不符时重发同一帧。
   */
  async writeBlock(addr: number, data: Uint8Array, flag?: number): Promise<void> {
    if (data.length <= 0 || data.length > WRITE_CHUNK_MAX) {
      throw new SessionError(`写长度必须在 1..${WRITE_CHUNK_MAX}`);
    }
    const blocked = protectedRegionFor(addr, data.length);
    if (blocked) {
      throw new SessionError(
        `拒绝写入 0x${addr.toString(16).toUpperCase()}（${data.length} B）：落在${describeRegion(blocked)}内`,
        'state',
      );
    }
    const payload = buildWriteRequest(this.protocol, addr, data, flag, this.requireSessionCookie());
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= BLOCK_ATTEMPTS; attempt++) {
      if (attempt > 1) await sleep(this.opts.retryDelayMs);
      try {
        const frame = await this.request(this.opcodes.writeReq, payload, this.opcodes.writeResp, {
          retries: 0,
          timeoutMs: this.timeoutFor('write'),
        });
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
        return;
      } catch (err) {
        lastError = err as Error;
        if ((err as SessionError).code === 'aborted') throw err;
        if (attempt < BLOCK_ATTEMPTS) {
          this.log(
            'info',
            `写 0x${addr.toString(16).toUpperCase()} 第 ${attempt} 次失败：${(err as Error).message}，重发`,
          );
        }
      }
    }
    throw lastError ?? new SessionError(`写 0x${addr.toString(16)} 失败`, FrameErrorCode.timeout);
  }

  /** 连续读，按 128 B 切片；任一块校验失败即整体抛错。 */
  async readRange(
    addr: number,
    length: number,
    onProgress?: (done: number, total: number) => void,
    signal?: CancelSignal,
  ): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      if (signal?.aborted) throw new SessionError('读取已取消', 'aborted');
      const chunk = Math.min(READ_CHUNK_MAX, length - done);
      const data = await this.readBlock(addr + done, chunk, signal);
      out.set(data, done);
      done += chunk;
      onProgress?.(done, length);
    }
    return out;
  }

  /** 连续写，按 128 B 切片；整段先做只读区判定，再逐块下发。 */
  async writeRange(addr: number, data: Uint8Array, onProgress?: (done: number, total: number) => void): Promise<void> {
    const blocked = protectedRegionFor(addr, data.length);
    if (blocked) {
      throw new SessionError(
        `拒绝写入 0x${addr.toString(16).toUpperCase()} 起 ${data.length} B：落在${describeRegion(blocked)}内`,
        'state',
      );
    }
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

  /** 透传任意帧（原始控制台用）；工厂测试消息号返回错误。 */
  async sendRaw(bytes: Uint8Array, expectType?: number, timeoutMs?: number): Promise<KFrame | null> {
    const decoded = decodeFrame(bytes);
    if (decoded.ok) {
      const reason = forbiddenOpcodeReason(decoded.frame.type);
      if (reason) throw new SessionError(`已拦截：${reason}`, 'state');
    }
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
