/** 消息号（k8_messages.dart / k82_messages.dart 中 encode/decode 的立即数）。 */
export type ProtocolId = 'K8' | 'K82';

export interface OpcodeSet {
  id: ProtocolId;
  label: string;
  connectReq: number;
  connectResp: number;
  readReq: number;
  readResp: number;
  writeReq: number;
  writeResp: number;
  aprsReq?: number;
  aprsResp?: number;
  /** 设备主动上报（APRS 收包） */
  aprsReport?: number;
  reboot: number;
}

export const OPCODES: Record<ProtocolId, OpcodeSet> = {
  K8: {
    id: 'K8',
    label: 'K8（UV-K10 Pro）',
    connectReq: 700, // 0x2BC
    connectResp: 701, // 0x2BD
    readReq: 707, // 0x2C3
    readResp: 708, // 0x2C4
    writeReq: 709, // 0x2C5
    writeResp: 710, // 0x2C6
    aprsReq: 733, // 0x2DD
    aprsResp: 734, // 0x2DE
    aprsReport: 737, // 0x2E1 —— 设备主动推送的 APRS 报文
    reboot: 1501, // 0x5DD
  },
  K82: {
    id: 'K82',
    label: 'K82',
    connectReq: 1300, // 0x514
    connectResp: 1301, // 0x515
    readReq: 1307, // 0x51B
    readResp: 1308, // 0x51C
    writeReq: 1309, // 0x51D
    writeResp: 1310, // 0x51E
    reboot: 1501,
  },
};

/** 工厂测试消息号：0x02D7 / 0x02DF，发送会被拦截。 */
export const FORBIDDEN_OPCODES: Record<number, string> = {
  727: '工厂测试指令 0x02D7（会锁测试模式）',
  735: '工厂测试指令 0x02DF（会锁测试模式）',
};

export function forbiddenOpcodeReason(type: number): string | null {
  return FORBIDDEN_OPCODES[type] ?? null;
}

/** 由消息号反查语义，用于日志着色与帧说明。 */
export function describeType(type: number): string {
  for (const set of Object.values(OPCODES)) {
    if (type === set.connectReq) return `${set.id} 握手请求`;
    if (type === set.connectResp) return `${set.id} 握手应答`;
    if (type === set.readReq) return `${set.id} 参数读请求`;
    if (type === set.readResp) return `${set.id} 参数读应答`;
    if (type === set.writeReq) return `${set.id} 参数写请求`;
    if (type === set.writeResp) return `${set.id} 参数写应答`;
    if (set.aprsReq !== undefined && type === set.aprsReq) return `${set.id} APRS 提交`;
    if (set.aprsResp !== undefined && type === set.aprsResp) return `${set.id} APRS 应答`;
    if (set.aprsReport !== undefined && type === set.aprsReport) return `${set.id} APRS 主动上报`;
    if (type === set.reboot) return `${set.id} 重启`;
  }
  return `未知消息号 ${type}`;
}

export const READ_CHUNK_MAX = 128;
export const WRITE_CHUNK_MAX = 128;

/**
 * 请求载荷实际长度：K8 读 12 B、K82 读 16 B。
 * K8 读请求：`00 30 01 00 | 80 00 | 00 00 | cookie u32`，cookie = 握手 magic。
 */
export const READ_REQUEST_SIZE: Record<ProtocolId, number> = { K8: 12, K82: 16 };
export const WRITE_REQUEST_SIZE: Record<ProtocolId, number> = { K8: 12, K82: 4 };

/** 应答头部长度：K8 读 8 B / 写 4 B；K82 读 4 B / 写 2 B。 */
export const READ_RESPONSE_HEADER: Record<ProtocolId, number> = { K8: 8, K82: 4 };
export const WRITE_RESPONSE_HEADER: Record<ProtocolId, number> = { K8: 4, K82: 2 };

/** 700 握手载荷实测 24 B（整帧 36 B）：magic u32 @0、timestamp u32 @4、其余 16 B 补零。 */
export const CONNECT_REQUEST_SIZE = 24;
export const CONNECT_RESPONSE_SIZE = 52;
