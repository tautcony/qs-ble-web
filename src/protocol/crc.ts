/**
 * CRC-16/X-25：init 0xFFFF、反射多项式 0x8408、xorout 0xFFFF。
 * 对应 k8_crc.dart 的指令级还原：
 *   crc = 0xFFFF; for b: crc ^= b; 8×(crc>>1 ^ 0x8408 若低位为 1); crc = ~crc
 *
 * 计算域 = 帧内 TYPE|PLEN|PAYLOAD（offset 4..8+PLEN）。
 */
export function crc16x25(data: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
    }
  }
  return (~crc) & 0xffff;
}

/** 常见校验值自测：ASCII "123456789" 的 CRC-16/X-25 应为 0x906E。 */
export const CRC_SELFTEST_INPUT = '123456789';
export const CRC_SELFTEST_EXPECT = 0x906e;
