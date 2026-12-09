import { readU16LE, readU32LE, writeU16LE, writeU32LE } from '../protocol/bytes';
import { encodeGb2312Fixed } from '../protocol/gb2312';
import { decodeFrame, encodeFrame } from '../protocol/frame';
import { OPCODES, type ProtocolId } from '../protocol/opcodes';
import type { DataHandler, RadioTransport, TransportInfo, VoidHandler } from './types';

/**
 * 内存镜像模拟电台：不接硬件也能把「连接 → 握手 → 读 → 改 → 写 → 重启」跑通。
 * 行为按反汇编结论实现：
 *   - 按 700/1300 回 52 字节握手应答
 *   - 707 回 addr(u32) | len(u16) | 2 保留 | data；1307 回 addr(u16) | len(u8) | 1 保留 | data
 *   - 709 写入内存并回 addr(u32)；1309 回 addr(u16)
 *   - 1501 重启不回包（真机此时会断连）
 *   - 应答按 20 字节切分后推送，用于验证 FrameStream 的半帧重组
 */
export class MockTransport implements RadioTransport {
  readonly kind = 'mock' as const;
  private dataHandlers: DataHandler[] = [];
  private disconnectHandlers: VoidHandler[] = [];
  private connected = false;
  private infoValue: TransportInfo | null = null;
  private randomCode = 0;
  /** 2 MB 内存镜像，初始为 0xFF（擦除态） */
  readonly memory = new Uint8Array(0x200000).fill(0xff);

  private protocol: ProtocolId;
  private opts: { latencyMs?: number; rxFragmentSize?: number; writable?: boolean };

  constructor(
    protocol: ProtocolId = 'K8',
    opts: { latencyMs?: number; rxFragmentSize?: number; writable?: boolean } = {},
  ) {
    this.protocol = protocol;
    this.opts = opts;
    this.seed();
  }

  private seed(): void {
    // 信道 1..8：145.50000 / 435.00000 交替，名称用 GB2312
    const samples = [
      { mhz: 145.5, name: '测试信道1' },
      { mhz: 145.55, name: '测试信道2' },
      { mhz: 435.0, name: 'U段中继' },
      { mhz: 438.5, name: '直频438' },
      { mhz: 145.0, name: '呼叫频率' },
      { mhz: 433.5, name: '备用1' },
      { mhz: 439.75, name: '备用2' },
      { mhz: 146.6, name: '气象' },
    ];
    if (this.protocol === 'K82') {
      // K82：信道 16 B/条，名称在独立表 0x0F50（16 B/条）
      samples.forEach((s, index) => {
        const base = index * 16;
        writeU32LE(this.memory, base, Math.round(s.mhz * 1e5));
        writeU32LE(this.memory, base + 4, Math.round(5 * 1e5));
        this.memory[base + 13] = 1;
        if (index < 5) this.memory[0x0d60 + index] = 1;
        this.memory.set(encodeGb2312Fixed(s.name, 16), 0x0f50 + index * 16);
      });
      return;
    }
    const recordSize = 64;
    samples.forEach((s, index) => {
      const base = index * recordSize;
      writeU32LE(this.memory, base, Math.round(s.mhz * 1e5));
      writeU32LE(this.memory, base + 4, Math.round(5 * 1e5));
      this.memory[base + 12] = 0;
      this.memory[base + 13] = 1;
      this.memory[base + 16] = 1;
      this.memory[base + 17] = 0;
      this.memory[base + 22] = 0;
      this.memory[base + 23] = 4;
      this.memory.set(encodeGb2312Fixed(s.name, 16), base + 24);
    });
    // 信道属性表：按接收频率落频段号，其余保持 0xFF（空槽）
    for (let i = 0; i < samples.length; i++) {
      this.memory[0x11000 + i] = samples[i].mhz < 174 ? 2 : 5;
    }
    // 一个像样的设置区
    this.memory[0x13000 + 2] = 3; // 发射限时
    this.memory[0x13000 + 41] = 20; // 界面复位
    this.memory[0x13000 + 280] = 0x55;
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
    this.connected = true;
    this.infoValue = {
      deviceName: `模拟电台 ${this.protocol}`,
      serviceUuid: '0000ff12-0000-1000-8000-00805f9b34fb',
      writeCharUuid: '0000fff1-0000-1000-8000-00805f9b34fb',
      notifyCharUuid: '0000fff2-0000-1000-8000-00805f9b34fb',
    };
    return this.infoValue;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.infoValue = null;
    this.disconnectHandlers.forEach((h) => h());
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (!this.connected) throw new Error('模拟设备未连接');
    const decoded = decodeFrame(bytes);
    if (!decoded.ok) {
      // 与真机一致：坏帧直接丢弃
      return;
    }
    const { type, payload } = decoded.frame;
    const ops = OPCODES[this.protocol];
    const latency = this.opts.latencyMs ?? 40;

    const reply = (respType: number, respPayload: Uint8Array) => {
      const frame = encodeFrame(respType, respPayload);
      setTimeout(() => this.emitFragmented(frame), latency);
    };

    if (type === ops.connectReq) {
      this.randomCode = readU32LE(payload, 0);
      reply(ops.connectResp, this.buildConnectResponse());
      return;
    }
    if (type === ops.readReq) {
      // 与 App 一致：K8 = addr u32 @0 / len u16 @4；K82 = addr u16 @0 / len u8 @2
      const isK82 = this.protocol === 'K82';
      const addr = isK82 ? readU16LE(payload, 0) : readU32LE(payload, 0);
      const len = isK82 ? payload[2] : readU16LE(payload, 4);
      const data = this.memory.slice(addr, Math.min(addr + len, this.memory.length));
      // 应答头：K8 8 B（addr u32 | len u16 | 2 保留），K82 4 B（addr u16 | len u8 | 1 保留）
      const header = isK82 ? 4 : 8;
      const resp = new Uint8Array(header + data.length);
      if (isK82) {
        writeU16LE(resp, 0, addr);
        resp[2] = data.length & 0xff;
        resp[3] = 0;
      } else {
        writeU32LE(resp, 0, addr);
        resp[4] = data.length & 0xff;
        resp[5] = (data.length >>> 8) & 0xff;
        resp[6] = 0;
        resp[7] = 0;
      }
      resp.set(data, header);
      reply(ops.readResp, resp);
      return;
    }
    if (type === ops.writeReq) {
      const isK82 = this.protocol === 'K82';
      const addr = isK82 ? readU16LE(payload, 0) : readU32LE(payload, 0);
      const len = isK82 ? payload[2] : readU16LE(payload, 4);
      const dataOffset = isK82 ? 4 : 12;
      if (this.opts.writable !== false && len <= 128 && payload.length >= dataOffset + len) {
        this.memory.set(payload.subarray(dataOffset, dataOffset + len), addr);
      }
      // 写应答只回地址：K8 4 B(u32)，K82 2 B(u16)
      const resp = new Uint8Array(isK82 ? 2 : 4);
      if (isK82) writeU16LE(resp, 0, addr);
      else writeU32LE(resp, 0, addr);
      reply(ops.writeResp, resp);
      return;
    }
    if (type === ops.reboot) {
      // 真机重启时不回应答
      return;
    }
  }

  /**
   * 52 字节握手应答，按 App 的 fromPayload 布局摆：
   *   0..15 版本串（C 字符串）| 16/17/18 三个 u8 | 20..35 uuid（4×u32）| 36..51 randCode（4×u32）
   */
  private buildConnectResponse(): Uint8Array {
    const out = new Uint8Array(52);
    const version = `${this.protocol}-V1.00.06`;
    for (let i = 0; i < version.length && i < 16; i++) out[i] = version.charCodeAt(i);
    out[16] = 1; // advanceFlag
    out[18] = 6; // paramsVersion
    const uuid = 'MOCK-0001-0000';
    for (let i = 0; i < uuid.length && i < 16; i++) out[20 + i] = uuid.charCodeAt(i);
    writeU32LE(out, 36, this.randomCode >>> 0);
    writeU32LE(out, 40, this.randomCode >>> 0);
    return out;
  }

  /** 模拟设备把回包分多片送达，用于验证帧重组。 */
  private emitFragmented(frame: Uint8Array): void {
    if (!this.connected) return;
    const size = this.opts.rxFragmentSize ?? 20;
    let offset = 0;
    const tick = () => {
      if (!this.connected || offset >= frame.length) return;
      const part = frame.subarray(offset, Math.min(offset + size, frame.length));
      this.dataHandlers.forEach((h) => h(part.slice()));
      offset += size;
      if (offset < frame.length) setTimeout(tick, 5);
    };
    tick();
  }
}
