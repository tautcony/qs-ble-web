import { extractAsciiRuns, randomU32, readU16LE, readU32LE, writeU16LE, writeU32LE } from './bytes';
import {
  CONNECT_REQUEST_SIZE,
  CONNECT_RESPONSE_SIZE,
  READ_CHUNK_MAX,
  READ_RESPONSE_HEADER,
  READ_REQUEST_SIZE,
  WRITE_CHUNK_MAX,
  WRITE_REQUEST_SIZE,
  type ProtocolId,
} from './opcodes';

/**
 * 载荷构造 / 解析。对应 k8_messages.dart 与 k82_messages.dart 的 encode / decode 方法。
 *
 * 两套协议的头布局**不同**，这一点是逐指令核对出来的，不能共用：
 *
 *   K8 读请求 12 B：  addr u32 @0 | len u16 @4 | 0 @6..7 | cookie u32 @8
 *                     （cookie = 握手 magic）
 *   K8 写请求：      addr u32 @0 | len u16 @4 | flag u8 @6 | 0 @7 | cookie u32 @8 | data @12
 *   K8 读应答：       addr u32 @0 | len u16 @4 | 6..7 保留（App 未读取） | data @8   （头 8 B）
 *   K8 写应答：       addr u32 @0                                          （头 4 B）
 *
 *   K82 读请求 16 B： addr u16 @0 | len u8 @2 | 0 @3 | cookie u32 @4 | 8 B 补零
 *   K82 写请求：      addr u16 @0 | len u8 @2 | 0 @3 | data @4
 *   K82 读应答：      addr u16 @0 | len u8 @2 | 3 保留（App 未读取） | data @4   （头 4 B）
 *   K82 写应答：      addr u16 @0                                           （头 2 B）
 *
 * 依据（asm/walkie_talkie_main/core/protocol/k8|k82/k8|k82_messages.dart）：
 *   - K8 encodeReadRequest  -> strh@4、strh wzr@6、str@8，发送 12 B
 *   - K8 encodeWriteRequest -> Allocate(0x118)、cmp data<=0x80、strh@4、strb flag@6、strb wzr@7、str@8、data@12
 *   - K8 decodeReadResponse -> cmp payload>=8、addr=ldr@0、len=ldrh@4、data=sublistView(8, len+8)
 *   - K82 encodeReadRequest -> Allocate(0x10)、_checkU16Address、strh@0、strb len@2、strb wzr@3、str@4
 *   - K82 encodeWriteRequest-> Allocate(0x110)、strh@0、strb len@2、strb wzr@3、拷贝区间 4..4+len
 *   - K82 decodeReadResponse-> cmp payload>=4、addr=ldrh@0、len=ldrb@2、data=sublistView(4, len+4)
 */

/** 单次数据上限：读写都是 128 B（K8 `cmp x6,#0x80`，K82 `_checkDataLength` cmp x2,#0x80）。 */
export { READ_CHUNK_MAX, WRITE_CHUNK_MAX };

/**
 * K8 写请求的第 6 字节 flag。反汇编里 K8 只有一个写调用点，且传入常量 1
 * （k8_parameter_client 在调用 encodeWriteRequest 前 `r2 = 1`，0xbdf2ac），
 * K82 走的是另一个字节（偏移 3）且值为 0。
 */
export const K8_WRITE_FLAG = 1;

export interface ReadRequestFields {
  addr: number;
  len: number;
  cookie: number;
}

export function buildReadRequest(
  protocol: ProtocolId,
  addr: number,
  len: number,
  cookie = 0,
): Uint8Array {
  const out = new Uint8Array(READ_REQUEST_SIZE[protocol]);
  if (protocol === 'K82') {
    if (addr > 0xffff) throw new Error(`K82 地址必须为 16 位，当前 0x${addr.toString(16)}`);
    if (len > 0xff) throw new Error(`K82 读长度必须 ≤255，当前 ${len}`);
    writeU16LE(out, 0, addr);
    out[2] = len & 0xff;
    out[3] = 0;
    writeU32LE(out, 4, cookie);
    return out;
  }
  writeU32LE(out, 0, addr);
  writeU16LE(out, 4, len);
  // 6..7 保留（App 显式写 0）
  writeU32LE(out, 8, cookie);
  return out;
}

export function buildWriteRequest(
  protocol: ProtocolId,
  addr: number,
  data: Uint8Array,
  flag: number = protocol === 'K8' ? K8_WRITE_FLAG : 0,
  cookie = 0,
): Uint8Array {
  if (data.length > WRITE_CHUNK_MAX) {
    throw new Error(`单次写入上限 ${WRITE_CHUNK_MAX} B，当前 ${data.length} B`);
  }
  const out = new Uint8Array(WRITE_REQUEST_SIZE[protocol] + data.length);
  if (protocol === 'K82') {
    if (addr > 0xffff) throw new Error(`K82 地址必须为 16 位，当前 0x${addr.toString(16)}`);
    writeU16LE(out, 0, addr);
    out[2] = data.length & 0xff;
    out[3] = 0;
    out.set(data, 4);
    return out;
  }
  writeU32LE(out, 0, addr);
  writeU16LE(out, 4, data.length);
  out[6] = flag & 0xff;
  out[7] = 0;
  writeU32LE(out, 8, cookie);
  out.set(data, 12);
  return out;
}

export interface ReadResponseFields {
  addr: number;
  len: number;
  data: Uint8Array;
  /** 应答声明长度大于实际可用字节（被截断）时为 true */
  truncated: boolean;
}

/**
 * 读应答：与 App 一样按协议取固定头部；头部不足或数据被截断就报错，
 * 不做“把整段当数据”的宽容回退——那会把 2 字节头残渣混进参数里。
 *
 * 注意：这里的 addr 是**应答里声明的地址**，不会被调用方的请求地址覆盖。
 * 会话层据此校验「应答是否对应本次请求」，错位/截断一律重试而不是当正常值收下。
 */
export function parseReadResponse(protocol: ProtocolId, payload: Uint8Array): ReadResponseFields {
  const header = READ_RESPONSE_HEADER[protocol];
  if (payload.length < header) {
    throw new Error(
      `读应答只有 ${payload.length} B，不足 ${protocol} 的 ${header} B 头部`,
    );
  }
  const addr = protocol === 'K82' ? readU16LE(payload, 0) : readU32LE(payload, 0);
  const len = protocol === 'K82' ? payload[2] : readU16LE(payload, 4);
  const available = payload.length - header;
  const truncated = len > available;
  const take = Math.min(len, available);
  return {
    addr,
    len,
    data: payload.subarray(header, header + take),
    truncated,
  };
}

export interface WriteResponseFields {
  addr: number;
}

/** 写应答只带一个地址：K8 是 u32，K82 是 u16。 */
export function parseWriteResponse(protocol: ProtocolId, payload: Uint8Array): WriteResponseFields {
  const need = protocol === 'K82' ? 2 : 4;
  if (payload.length < need) {
    throw new Error(`写应答只有 ${payload.length} B，${protocol} 至少需要 ${need} B 地址字段`);
  }
  return { addr: protocol === 'K82' ? readU16LE(payload, 0) : readU32LE(payload, 0) };
}

export function buildRebootPayload(): Uint8Array {
  return new Uint8Array(0);
}

export interface ConnectPayloadOptions {
  /** 手动指定握手载荷 */
  override?: Uint8Array;
  random?: number;
  timestamp?: number;
}

/**
 * 握手请求：载荷 24 B（整帧 36 B）。
 * 布局：magicCode u32 @0、timestamp u32 @4、其余 16 B 全 0。
 * App 发包：`AB CD 1C 00 BC 02 18 00 db 60 f0 9e 20 0e 18 6b 00… 61 6D DC BA`。
 */
export function buildConnectPayload(opts: ConnectPayloadOptions = {}): Uint8Array {
  if (opts.override && opts.override.length) return opts.override;
  const out = new Uint8Array(CONNECT_REQUEST_SIZE);
  writeU32LE(out, 0, (opts.random ?? randomU32()) >>> 0);
  writeU32LE(out, 4, (opts.timestamp ?? Math.floor(Date.now() / 1000)) >>> 0);
  return out;
}

/** 握手载荷 @0 的 magic 就是后续读/写请求的会话 cookie。 */
export function sessionCookieFromConnectPayload(payload: Uint8Array): number {
  return readU32LE(payload, 0);
}

export interface HandshakeResult {
  raw: Uint8Array;
  /** 可打印 ASCII 片段（固件版本串通常在这里） */
  strings: { offset: number; text: string }[];
  /** 对齐到 2 字节的所有 u32 候选值，供人工判定 */
  words: { offset: number; value: number; hex: string }[];
  version?: string;
}

/**
 * 握手应答：52 字节整。
 * 0..7 为 C 字符串版本串，8..51 为状态/随机字节；
 * 字段偏移未确定，保留原始载荷 + 候选视图。
 */
export function parseConnectResponse(payload: Uint8Array): HandshakeResult {
  const strings = extractAsciiRuns(payload, 4);
  const words: HandshakeResult['words'] = [];
  for (let off = 0; off + 4 <= payload.length; off += 2) {
    const value = readU32LE(payload, off);
    words.push({ offset: off, value, hex: '0x' + value.toString(16).toUpperCase().padStart(8, '0') });
  }
  // 真机 701 的版本串是 "8.01.49\0"，仅 8 B；其后是随机字节，不能取满 16 B，
  // 否则会把随机字节拼进版本串。遇第一个 NUL 即截止。
  const head = payload.subarray(0, 16);
  const nul = head.indexOf(0);
  const cstr = String.fromCharCode(...head.subarray(0, nul < 0 ? head.length : nul));
  const version = /[\x20-\x7e]{3,}/.test(cstr) ? cstr : strings.find((s) => /\d/.test(s.text))?.text;
  return { raw: payload, strings, words, version };
}

export const CONNECT_RESPONSE_LENGTH = CONNECT_RESPONSE_SIZE;

/**
 * APRS 文本提交（K8 733）：载荷不是裸 AX.25 帧。
 * App 的 encodeAprsPayload（`0x77b1e0` 分配 264 B、`0x77b1d8` 限帧长 ≤128、
 * `0x77b25c/0x77b288` 拷贝到 4..4+len）构造为：
 *   `len u16@0 | 0 u16@2 | AX.25 帧@4`
 * 应答 734 只回 1 B 状态。
 */
export function buildAprsPayload(ax25Frame: Uint8Array): Uint8Array {
  if (ax25Frame.length < 1 || ax25Frame.length > 128) {
    throw new Error(`APRS 帧长度必须在 1..128 B，当前 ${ax25Frame.length} B`);
  }
  const out = new Uint8Array(ax25Frame.length + 4);
  writeU16LE(out, 0, ax25Frame.length);
  // 2..3 保留为 0
  out.set(ax25Frame, 4);
  return out;
}

/**
 * 对应 K8RadioProtocol::encodeAprsFixedPosDms：
 * 把绝对度数编码为 `deg * 1000000 + round(decimalMinutes * 10000)`。
 */
export function encodeAprsFixedPosDms(degAbs: number): number {
  const abs = Math.abs(degAbs);
  const deg = Math.floor(abs);
  const mins = Number(((abs - deg) * 60).toPrecision(4));
  return deg * 1_000_000 + Math.round(mins * 10_000);
}

/**
 * K8 位置同步请求（复用 opcode 700，24 B）：
 *   magic u32@0 | utcSec u32@4 | type=1 u8@8 | latHem u8@9 | lonHem u8@10 | 0@11
 *   | latDms u32@12 | lonDms u32@16 | altitude u32@20
 */
export function buildLocationSyncPayload(
  magic: number,
  lat: number,
  lon: number,
  altitudeMeters = 0,
  timestampSec = Math.floor(Date.now() / 1000),
): Uint8Array {
  const out = new Uint8Array(CONNECT_REQUEST_SIZE);
  writeU32LE(out, 0, magic >>> 0);
  writeU32LE(out, 4, timestampSec >>> 0);
  out[8] = 1;
  out[9] = lat < 0 ? 0x53 : 0x4e; // 'S' / 'N'
  out[10] = lon < 0 ? 0x57 : 0x45; // 'W' / 'E'
  out[11] = 0;
  writeU32LE(out, 12, encodeAprsFixedPosDms(lat));
  writeU32LE(out, 16, encodeAprsFixedPosDms(lon));
  writeU32LE(out, 20, Math.max(0, Math.round(altitudeMeters)));
  return out;
}
