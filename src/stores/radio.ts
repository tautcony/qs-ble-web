import { computed, reactive, shallowRef } from 'vue';
import { fromHex } from '../protocol/bytes';
import { getMap } from '../devices/mapModel';
import { GATT_PROFILES, shortUuid } from '../devices/profiles';
import { encodeFrame } from '../protocol/frame';
import { buildConnectPayload, type HandshakeResult } from '../protocol/messages';
import { OPCODES, type ProtocolId } from '../protocol/opcodes';
import { DEFAULT_SESSION_OPTIONS, RadioSession, type CancelSignal, type LogDir, type SessionOptions } from '../protocol/session';
import { MockTransport } from '../transport/mock';
import { TransportError, type RadioTransport, type TransportInfo } from '../transport/types';
import { WebBluetoothTransport } from '../transport/webBluetooth';

export interface LogEntry {
  id: number;
  time: string;
  dir: LogDir;
  message: string;
  hex?: string;
  type?: number;
  size?: number;
}

export type ConnStatus = 'idle' | 'connecting' | 'connected' | 'ready' | 'error';

export interface ProgressState {
  label: string;
  done: number;
  total: number;
  /** 传输速率，读取备份时用于显示 KB/s 与剩余时间 */
  bytesPerSec?: number;
}

/** 写完到重启之间的等待时长 */
const REBOOT_DELAY_MS = 200;

let logSeq = 0;
const MAX_LOGS = 800;

const settings = reactive({
  timeoutMs: DEFAULT_SESSION_OPTIONS.timeoutMs,
  retries: DEFAULT_SESSION_OPTIONS.retries,
  retryDelayMs: DEFAULT_SESSION_OPTIONS.retryDelayMs,
  namePrefix: '',
  acceptAll: false,
  /** 写入后自动重启 */
  rebootAfterWrite: true,
});

/** 控制台「握手载荷（高级）」设置的自定义载荷；为 null 时自动生成载荷。 */
const handshakeOverride = shallowRef<Uint8Array | null>(null);

const state = reactive({
  kind: null as null | 'ble' | 'mock',
  status: 'idle' as ConnStatus,
  protocol: 'K8' as ProtocolId,
  info: null as TransportInfo | null,
  handshake: null as HandshakeResult | null,
  logs: [] as LogEntry[],
  busy: false,
  busyLabel: '',
  progress: null as ProgressState | null,
  lastError: '',
  mockMemorySize: 0,
});

const transportRef = shallowRef<RadioTransport | null>(null);
const sessionRef = shallowRef<RadioSession | null>(null);
/** 当前整段读取的可取消令牌（备份页的「取消」按钮用） */
const cancelToken = shallowRef<CancelSignal | null>(null);
/** 主动断开连接期间忽略链路断开事件 */
let closing = false;

function pushLog(dir: LogDir, message: string, detail?: { type?: number; hex?: string; size?: number }): void {
  state.logs.push({
    id: ++logSeq,
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    dir,
    message,
    hex: detail?.hex,
    type: detail?.type,
    size: detail?.size,
  });
  if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS);
}

function clearLogs(): void {
  state.logs = [];
}

function currentSession(): RadioSession {
  const session = sessionRef.value;
  if (!session) throw new Error('尚未建立会话，请先连接设备');
  return session;
}

function sessionOptions(): SessionOptions {
  return {
    timeoutMs: settings.timeoutMs,
    retries: settings.retries,
    retryDelayMs: settings.retryDelayMs,
  };
}

function buildTransport(kind: 'ble' | 'mock'): RadioTransport {
  if (kind === 'mock') return new MockTransport(state.protocol, { latencyMs: 40 });
  const profile = GATT_PROFILES.find((p) => p.id === state.protocol) ?? GATT_PROFILES[0];
  return new WebBluetoothTransport({
    profile,
    namePrefix: settings.namePrefix || undefined,
    acceptAll: settings.acceptAll,
  });
}

async function connect(kind: 'ble' | 'mock'): Promise<void> {
  if (state.status !== 'idle' && state.status !== 'error') await disconnect();
  state.status = 'connecting';
  state.lastError = '';
  state.handshake = null;
  try {
    const transport = buildTransport(kind);
    const info = await transport.connect();
    transportRef.value = transport;
    // 链路断开时同步降级会话状态
    transport.onDisconnect(() => {
      if (transportRef.value !== transport) return;
      if (state.status === 'idle' || closing) return;
      state.status = 'error';
      state.lastError = 'BLE 链路已断开';
      state.progress = null;
      pushLog('error', 'BLE 链路已断开，需重新连接');
    });
    state.kind = kind;
    state.info = info;
    state.mockMemorySize = kind === 'mock' ? (transport as MockTransport).memory.length : 0;
    pushLog(
      'info',
      `已连接 ${info.deviceName}｜service ${info.serviceUuid ?? '—'}｜写 ${info.writeCharUuid ?? '—'}｜通知 ${info.notifyCharUuid ?? '—'}`,
    );
    if (info.characters?.length) {
      pushLog(
        'info',
        `GATT 发现：${info.characters
          .map((c) => `${c.uuid}[${c.properties.join(',') || '—'}]`)
          .join(' · ')}`,
      );
    }
    if (info.warning) pushLog('error', `⚠ ${info.warning}`);
    if (info.notifyCharUuids?.length) {
      pushLog(
        'info',
        `已订阅通知 ${info.notifyCharUuids.length} 个特征：${info.notifyCharUuids
          .map((u) => (shortUuid(u) === u ? u : shortUuid(u)))
          .join(', ')}`,
      );
    }
    sessionRef.value = new RadioSession(transport, state.protocol, sessionOptions(), pushLog);
    state.status = 'connected';
    await handshake(handshakeOverride.value ?? undefined);
  } catch (err) {
    state.status = 'error';
    state.lastError = (err as Error).message;
    pushLog('error', `连接失败：${(err as Error).message}`);
    await disconnect(true);
    throw err;
  }
}

function rebuildSession(protocol: ProtocolId): void {
  sessionRef.value?.dispose();
  state.protocol = protocol;
  sessionRef.value = new RadioSession(transportRef.value!, protocol, sessionOptions(), pushLog);
}

/** 链路探测：把同一帧依次发到每个可写特征，命中后重建会话并立即握手。 */
async function probeLink(override: Uint8Array | undefined, protocol: ProtocolId): Promise<boolean> {
  const transport = transportRef.value;
  if (!transport?.probeWriteCandidates) return false;

  const frame = encodeFrame(OPCODES[protocol].connectReq, override ?? buildConnectPayload());
  pushLog('info', `正在探测写特征（${protocol} · ${frame.length} B）…`);
  const results = await transport.probeWriteCandidates(frame, 700);
  if (!results.length) {
    pushLog('error', '链路探测：没有可写特征，传输层异常');
    return false;
  }
  for (const r of results) {
    pushLog(
      r.ok ? 'info' : 'error',
      `探测 ${r.uuid}：${r.ok ? `收到 ${r.rxBytes} B` : '无回包'}${r.error ? `（${r.error}）` : ''}`,
    );
  }
  const hit = results.find((r) => r.ok);
  if (!hit) {
    pushLog('error', '链路探测未找到可回包的写特征，请检查连接或协议设置');
    return false;
  }
  pushLog('info', `已找到写特征 ${hit.uuid}，正在重新握手`);
  transport.setWriteChar?.(hit.uuid);
  rebuildSession(protocol);
  try {
    state.handshake = await currentSession().handshake(override);
    state.status = 'ready';
    return true;
  } catch (err) {
    pushLog('error', `命中写特征后握手仍失败：${(err as Error).message}`);
    return false;
  }
}

async function handshake(override?: Uint8Array): Promise<void> {
  if (!sessionRef.value) throw new Error('尚未建立会话，请先连接设备');
  state.status = 'connected';
  state.lastError = '';

  const ble = state.kind === 'ble';
  const protocol = state.protocol;
  const sess = currentSession();
  // 探测前的首次握手只打一发：静默设备重试多少次都不会回，省掉白等的退避时间
  if (ble) sess.setOptions({ retries: 0 });
  try {
    state.handshake = await sess.handshake(override);
    sess.setOptions({ retries: settings.retries });
    state.status = 'ready';
  } catch (err) {
    sess.setOptions({ retries: settings.retries });
    const lastErr = err as Error;
    state.status = 'connected';
    state.lastError = lastErr.message;
    pushLog('error', `${protocol} 握手失败：${lastErr.message}`);
    // 一个字节都没回来时，先怀疑写/通知特征角色选错了（链路问题）
    if (ble && lastErr.message.includes('超时')) {
      if (await probeLink(override, protocol)) return;
    }
    throw lastErr;
  }
}

/** 链路诊断：输出 GATT 结构 + 两种协议在所有可写特征上的探测结果。 */
async function diagnose(): Promise<void> {
  const info = state.info;
  if (info) {
    pushLog('info', `设备 ${info.deviceName}｜service ${info.serviceUuid ?? '—'}`);
    if (info.characters?.length) {
      pushLog(
        'info',
        `GATT：${info.characters.map((c) => `${c.uuid}[${c.properties.join(',') || '—'}]`).join(' · ')}`,
      );
    }
    pushLog(
      'info',
      `已订阅通知：${(info.notifyCharUuids ?? []).map((u) => shortUuid(u)).join(', ') || '—'}`,
    );
  }
  if (!transportRef.value?.probeWriteCandidates) {
    pushLog('info', '模拟设备无需链路诊断');
    return;
  }
  // 先读一遍可读特征：能读到字节说明链路本身是活的，问题就只在"写进去的帧不被接受"
  const reader = transportRef.value.readChars;
  if (reader) {
    pushLog('info', '—— 读取可读特征 ——');
    const reads = await reader.call(transportRef.value);
    if (!reads.length) pushLog('info', '该服务没有可读特征');
    for (const r of reads) {
      pushLog(r.error ? 'error' : 'info', `读取 ${r.uuid}：${r.error ? `失败（${r.error}）` : r.hex || '(空)'}`);
    }
  }
  for (const protocol of ['K8', 'K82'] as ProtocolId[]) {
    pushLog('info', `—— 用 ${protocol} 握手帧探测 ——`);
    if (await probeLink(undefined, protocol)) {
      pushLog('info', `诊断完成：使用 ${protocol} 协议，写特征已自动切换`);
      return;
    }
  }
  pushLog('error', '诊断完成，未找到可回包的写特征。请检查设备连接与协议设置。');
}

async function disconnect(silent = false): Promise<void> {
  closing = true;
  try {
    sessionRef.value?.dispose();
    if (transportRef.value) await transportRef.value.disconnect();
  } catch (err) {
    if (!silent) pushLog('error', `断开时出错：${(err as Error).message}`);
  } finally {
    closing = false;
    cancelToken.value = null;
    sessionRef.value = null;
    transportRef.value = null;
    state.status = 'idle';
    state.kind = null;
    state.info = null;
    state.handshake = null;
    state.progress = null;
    state.lastError = '';
    state.busy = false;
  }
}

async function withBusy<T>(label: string, fn: () => Promise<T>): Promise<T> {
  state.busy = true;
  state.busyLabel = label;
  try {
    const result = await fn();
    state.lastError = '';
    if (state.status === 'error' && sessionRef.value) state.status = 'ready';
    return result;
  } catch (err) {
    state.lastError = (err as Error).message;
    // 链路类错误同步把会话状态置为异常
    if (err instanceof TransportError) {
      state.status = 'error';
    }
    pushLog('error', `${label} 失败：${(err as Error).message}`);
    throw err;
  } finally {
    state.busy = false;
    state.busyLabel = '';
    state.progress = null;
  }
}

async function readRange(addr: number, length: number, label = '读取'): Promise<Uint8Array> {
  return withBusy(label, async () => {
    state.progress = { label, done: 0, total: length };
    const data = await currentSession().readRange(addr, length, (done, total) => {
      state.progress = { label, done, total };
    });
    pushLog('info', `${label} 完成：0x${addr.toString(16).toUpperCase()} 起 ${length} B`);
    return data;
  });
}

async function readRanges(
  ranges: { start: number; length: number }[],
  label = '读取',
): Promise<Uint8Array[]> {
  const totalBytes = ranges.reduce((n, r) => n + r.length, 0);
  return withBusy(label, async () => {
    const results: Uint8Array[] = [];
    let completedBytes = 0;
    state.progress = { label, done: 0, total: Math.max(1, totalBytes) };
    for (const seg of ranges) {
      const data = await currentSession().readRange(seg.start, seg.length, (done) => {
        state.progress = { label, done: completedBytes + done, total: Math.max(1, totalBytes) };
      });
      completedBytes += seg.length;
      results.push(data);
    }
    pushLog('info', `${label} 完成：共 ${ranges.length} 段 / ${totalBytes} B`);
    return results;
  });
}

async function writeRange(addr: number, data: Uint8Array, label = '写入'): Promise<void> {
  return withBusy(label, async () => {
    state.progress = { label, done: 0, total: data.length };
    await currentSession().writeRange(addr, data, (done, total) => {
      state.progress = { label, done, total };
    });
    pushLog('info', `${label} 完成：0x${addr.toString(16).toUpperCase()} 起 ${data.length} B`);
  });
}

/** 一批写入结束后的收尾：等待 200 ms 后发送重启。整批调用一次。 */
async function finishWrite(): Promise<void> {
  if (!settings.rebootAfterWrite) return;
  await new Promise((r) => setTimeout(r, REBOOT_DELAY_MS));
  try {
    await currentSession().reboot();
    pushLog('info', `写入完成，已发送重启指令（等待 ${REBOOT_DELAY_MS} ms 落盘）`);
  } catch (err) {
    pushLog('error', `重启指令发送失败：${(err as Error).message}`);
  }
}

/** 读取一段 Flash（可取消），进度包含已完成字节与速率。 */
async function readFlash(start: number, length: number, label = '读取 Flash'): Promise<Uint8Array> {
  const token: CancelSignal = { aborted: false };
  cancelToken.value = token;
  const started = performance.now();
  try {
    return await withBusy(label, async () => {
      state.progress = { label, done: 0, total: length };
      const data = await currentSession().readRange(
        start,
        length,
        (done, total) => {
          const elapsed = Math.max(0.1, (performance.now() - started) / 1000);
          state.progress = {
            label,
            done,
            total,
            bytesPerSec: done / elapsed,
          };
        },
        token,
      );
      const elapsed = Math.max(0.1, (performance.now() - started) / 1000);
      pushLog(
        'info',
        `${label} 完成：0x${start.toString(16).toUpperCase()} 起 ${length} B，${(length / elapsed / 1024).toFixed(1)} KiB/s`,
      );
      return data;
    });
  } finally {
    cancelToken.value = null;
  }
}

/** 请求取消正在进行的整段读取（当前块读完后停下）。 */
function cancelTransfer(): void {
  const token = cancelToken.value;
  if (!token) return;
  token.aborted = true;
  pushLog('info', '已请求取消读取，等待当前数据块返回…');
}

async function reboot(): Promise<void> {
  await withBusy('重启', async () => {
    await currentSession().reboot();
  });
}

async function sendLocation(lat: number, lon: number, altitudeMeters = 0): Promise<void> {
  await withBusy('推送定位', async () => {
    await currentSession().sendLocation(lat, lon, altitudeMeters);
  });
}

async function sendRawFrame(hex: string, expectType?: number, timeoutMs?: number) {
  const bytes = fromHex(hex);
  return withBusy('发送原始帧', async () => currentSession().sendRaw(bytes, expectType, timeoutMs));
}

function mockMemory(): Uint8Array | null {
  const t = transportRef.value;
  if (t && t.kind === 'mock') return (t as MockTransport).memory;
  return null;
}

const map = computed(() => getMap(state.protocol));
const isReady = computed(() => state.status === 'ready');
const session = computed(() => sessionRef.value);

export function useRadio() {
  return {
    state,
    settings,
    map,
    isReady,
    session,
    connect,
    disconnect,
    handshake,
    diagnose,
    readRange,
    readRanges,
    readFlash,
    cancelTransfer,
    writeRange,
    finishWrite,
    reboot,
    sendLocation,
    sendRawFrame,
    clearLogs,
    pushLog,
    handshakeOverride,
    mockMemory,
    TransportError,
  };
}
