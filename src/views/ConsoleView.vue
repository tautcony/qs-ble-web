<script setup lang="ts">
import { computed, inject, ref, shallowRef, watch } from 'vue';
import {
  NAlert,
  NButton,
  NCard,
  NCheckbox,
  NCollapse,
  NCollapseItem,
  NDescriptions,
  NDescriptionsItem,
  NDivider,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NSelect,
  NSpace,
  NTag,
  NTooltip,
  useDialog,
  useMessage,
} from 'naive-ui';
import type { AppTab } from '../App.vue';
import HexDump from '../components/HexDump.vue';
import { describeRegion, protectedRegionFor, runtimeStateRegionFor } from '../devices/memoryMap';
import { fromHex, toHex } from '../protocol/bytes';
import { decodeFrame, describeFrame, encodeFrame } from '../protocol/frame';
import { buildConnectPayload } from '../protocol/messages';
import { forbiddenOpcodeReason, OPCODES } from '../protocol/opcodes';
import { useRadio } from '../stores/radio';

const { state, isReady, sendRawFrame, readRange, writeRange, pushLog, handshake, handshakeOverride } = useRadio();
const message = useMessage();
const dialog = useDialog();
const navigateTo = inject<(tab: AppTab) => void>('navigateTo');

const rawHex = ref('');
const expectType = ref<number | null>(null);
const lastRaw = shallowRef<Uint8Array | null>(null);

const opcodeOptions = computed(() => {
  const set = OPCODES[state.protocol];
  return [
    { label: `${set.id} 握手请求 (${set.connectReq})`, value: set.connectReq },
    { label: `${set.id} 参数读 (${set.readReq})`, value: set.readReq },
    { label: `${set.id} 参数写 (${set.writeReq})`, value: set.writeReq },
    { label: `${set.id} 重启 (${set.reboot})`, value: set.reboot },
    { label: 'K8 握手 (700)', value: 700 },
    { label: 'K82 握手 (1300)', value: 1300 },
  ];
});
const builderType = ref<number>(OPCODES[state.protocol].readReq);
const builderPayload = ref('');

const builderFrame = computed(() => {
  try {
    const payload = builderPayload.value.trim() ? fromHex(builderPayload.value) : new Uint8Array(0);
    return encodeFrame(builderType.value, payload);
  } catch {
    return null;
  }
});

/** 当前消息号是否属于工厂测试指令（0x02D7 / 0x02DF）。 */
const builderForbidden = computed(() => forbiddenOpcodeReason(builderType.value));

const builderCheck = computed(() => {
  if (!builderFrame.value) return null;
  const decoded = decodeFrame(builderFrame.value);
  return decoded.ok ? '帧结构自检通过（头/长度/CRC/尾）' : decoded.message;
});

const addrHex = ref('0000');
const addrLen = ref(16);
const addrData = ref('');
const addrResult = shallowRef<Uint8Array | null>(null);
const addrBase = ref(0);

const useOverride = ref(false);
const payloadHex = ref('');
const generatedPayloadHex = computed(() => toHex(buildConnectPayload(), ' '));

watch(
  [useOverride, payloadHex],
  ([enabled, hex]) => {
    if (!enabled || !hex.trim()) {
      handshakeOverride.value = null;
      return;
    }
    try {
      handshakeOverride.value = fromHex(hex);
    } catch {
      handshakeOverride.value = null;
    }
  },
  { immediate: true },
);

function fillGeneratedPayload() {
  payloadHex.value = generatedPayloadHex.value;
  useOverride.value = true;
}

async function doHandshakeWithOverride() {
  try {
    await handshake(handshakeOverride.value ?? undefined);
    message.success('握手完成');
  } catch (err) {
    message.error((err as Error).message);
  }
}

const frameRows = computed(() => (lastRaw.value ? describeFrame(lastRaw.value) : []));

function parseAddr(text: string): number {
  const s = text.trim().toLowerCase().replace(/^0x/, '');
  const v = parseInt(s || '0', 16);
  if (Number.isNaN(v)) throw new Error('地址必须是十六进制，如 13000');
  return v;
}

async function sendRaw() {
  try {
    const detail = expectType.value ?? undefined;
    const result = await sendRawFrame(rawHex.value, detail, detail ? 1000 : undefined);
    if (result) {
      lastRaw.value = result.raw;
      message.success(`收到应答，消息号 ${result.type}`);
    } else {
      message.success('已发送（未等待应答）');
    }
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function sendBuilt() {
  if (!builderFrame.value) {
    message.error('载荷十六进制无效');
    return;
  }
  if (builderForbidden.value) {
    message.error(`已拦截：${builderForbidden.value}`);
    return;
  }
  rawHex.value = toHex(builderFrame.value, ' ');
  expectType.value = builderType.value + 1;
  await sendRaw();
}

async function doRead() {
  try {
    const addr = parseAddr(addrHex.value);
    const data = await readRange(addr, addrLen.value, '按地址读取');
    addrResult.value = data;
    addrBase.value = addr;
    message.success(`读到 ${data.length} B`);
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function doWrite() {
  let addr = 0;
  let data: Uint8Array;
  try {
    addr = parseAddr(addrHex.value);
    data = fromHex(addrData.value);
  } catch (err) {
    message.error((err as Error).message);
    return;
  }
  if (!data.length) {
    message.warning('请输入要写入的十六进制数据');
    return;
  }
  // 只读区：直接拒绝
  const blocked = protectedRegionFor(addr, data.length);
  if (blocked) {
    dialog.error({
      title: '拒绝写入：只读区',
      content: `0x${addr.toString(16).toUpperCase()} 起 ${data.length} B 落在${describeRegion(blocked)}，已阻断。`,
      positiveText: '知道了',
    });
    return;
  }
  const runtime = runtimeStateRegionFor(addr, data.length);
  if (runtime) {
    dialog.warning({
      title: '写入运行时状态区',
      content: `${describeRegion(runtime)}，写入会立即改变机器当前显示的信道/频率。`,
      positiveText: '继续写入',
      negativeText: '取消',
      onPositiveClick: () => void performWrite(addr, data),
    });
    return;
  }
  await performWrite(addr, data);
}

async function performWrite(addr: number, data: Uint8Array) {
  try {
    await writeRange(addr, data, '按地址写入');
    message.success(`已写入 ${data.length} B`);
  } catch (err) {
    message.error((err as Error).message);
  }
}

function fillFromLast() {
  if (!lastRaw.value) return;
  rawHex.value = toHex(lastRaw.value, ' ');
}

function logFrame() {
  if (!lastRaw.value) return;
  pushLog('info', '当前帧已加入日志', { hex: toHex(lastRaw.value, ' ') });
}
</script>

<template>
  <div class="view">
    <n-alert v-if="!isReady" type="info" :bordered="false" class="mb">
      <div class="alert-row">
        <span>设备未就绪</span>
        <n-button size="tiny" type="primary" @click="navigateTo?.('connect')">前往连接 →</n-button>
      </div>
    </n-alert>

    <div class="console-grid">
      <div class="col">
        <n-card size="small" title="按地址读写（Memory Inspector）" class="card-panel mb">
          <n-form label-placement="left" label-width="80" size="small">
            <n-form-item label="起始地址">
              <n-input v-model:value="addrHex" placeholder="十六进制，如 0000 / 13000" style="width: 160px" class="mono" />
              <span class="hint">K8 信道 0x0000 · 设置区 0x13000</span>
            </n-form-item>
            <n-form-item label="读取长度">
              <n-input-number v-model:value="addrLen" :min="1" :max="4096" style="width: 140px">
                <template #suffix>B</template>
              </n-input-number>
            </n-form-item>
            <n-form-item label="写入数据">
              <n-input v-model:value="addrData" type="textarea" :rows="2" placeholder="输入十六进制数据，超长自动分段" class="mono" />
            </n-form-item>
          </n-form>
          <n-space>
            <n-button size="small" type="primary" :disabled="!isReady" :loading="state.busy" @click="doRead">读取内存</n-button>
            <n-button size="small" type="warning" :disabled="!isReady" :loading="state.busy" @click="doWrite">写入内存</n-button>
          </n-space>
          <div class="hint-block">
            只读：<span class="mono">0x020000–0x021000</span> · <span class="mono">0x0A0000–0x0A6000</span> · <span class="mono">0x1FF000+</span>
          </div>
          <n-divider style="margin: 12px 0" />
          <HexDump :bytes="addrResult" :base-addr="addrBase" :max-rows="24" />
        </n-card>

        <n-card size="small" class="card-panel">
          <n-collapse>
            <n-collapse-item title="握手载荷覆盖（高级）" name="override">
              <n-space vertical :size="10">
                <n-space align="center" wrap>
                  <n-button size="small" quaternary @click="fillGeneratedPayload">生成默认载荷</n-button>
                  <n-checkbox v-model:checked="useOverride">启用自定义载荷</n-checkbox>
                  <n-button size="small" type="primary" :disabled="!state.info" @click="doHandshakeWithOverride">
                    重新握手
                  </n-button>
                </n-space>
                <n-input
                  v-model:value="payloadHex"
                  type="textarea"
                  :rows="3"
                  placeholder="输入十六进制载荷，可直接粘贴"
                  class="mono"
                />
                <n-tooltip trigger="hover">
                  <template #trigger>
                    <span class="hint-inline">载荷由随机码与时间戳组成，其余补 0</span>
                  </template>
                  启用后将用于后续连接与重新握手。
                </n-tooltip>
              </n-space>
            </n-collapse-item>
          </n-collapse>
        </n-card>
      </div>

      <div class="col">
        <n-card size="small" title="帧构造器" class="card-panel mb">
          <n-form label-placement="left" label-width="76" size="small">
            <n-form-item label="消息号">
              <n-select v-model:value="builderType" :options="opcodeOptions" filterable />
            </n-form-item>
            <n-form-item label="载荷 hex">
              <n-input
                v-model:value="builderPayload"
                type="textarea"
                :rows="2"
                placeholder="输入十六进制载荷，留空表示无载荷"
                class="mono"
              />
            </n-form-item>
          </n-form>
          <div v-if="builderFrame" class="preview">
            <div class="preview-head">
              <span class="preview-label">整帧预览（{{ builderFrame.length }} B）</span>
              <n-tag size="tiny" :type="builderCheck?.includes('通过') ? 'success' : 'error'" :bordered="false">
                {{ builderCheck }}
              </n-tag>
            </div>
            <div class="raw-hex mono">{{ toHex(builderFrame, ' ') }}</div>
          </div>
          <n-space class="mt">
            <n-button
              size="small"
              type="primary"
              :disabled="!builderFrame || !!builderForbidden"
              @click="sendBuilt"
            >
              发送并等待应答
            </n-button>
            <n-button size="small" quaternary :disabled="!builderFrame" @click="rawHex = toHex(builderFrame!, ' ')">
              填入原始发送
            </n-button>
            <n-tag v-if="builderForbidden" size="small" type="error" :bordered="false">
              已禁用：{{ builderForbidden }}
            </n-tag>
          </n-space>
        </n-card>

        <n-card size="small" title="原始帧发送" class="card-panel mb">
          <n-form label-placement="left" label-width="76" size="small">
            <n-form-item label="整帧 hex">
              <n-input
                v-model:value="rawHex"
                type="textarea"
                :rows="3"
                placeholder="AB CD ... DC BA，含帧头帧尾与 CRC"
                class="mono"
              />
            </n-form-item>
            <n-form-item label="期望应答">
              <n-input-number v-model:value="expectType" :min="0" :max="65535" placeholder="留空不等待" style="width: 150px" />
              <span class="hint">1 s 超时等待</span>
            </n-form-item>
          </n-form>
          <n-space>
            <n-button size="small" type="primary" :loading="state.busy" @click="sendRaw">发送</n-button>
            <n-button size="small" quaternary :disabled="!lastRaw" @click="fillFromLast">回填上一帧</n-button>
            <n-button size="small" quaternary :disabled="!lastRaw" @click="logFrame">写入日志</n-button>
          </n-space>
        </n-card>

        <n-card v-if="lastRaw" size="small" title="最近一帧解析" class="card-panel">
          <n-descriptions :column="1" size="small" bordered label-placement="left">
            <n-descriptions-item v-for="row in frameRows" :key="row.label" :label="row.label">
              <span class="mono">{{ row.value }}</span>
              <span v-if="row.note" class="note">{{ row.note }}</span>
              <span class="offset">@{{ row.offset }}</span>
            </n-descriptions-item>
          </n-descriptions>
          <HexDump class="mt" :bytes="lastRaw" :max-rows="16" />
        </n-card>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mb {
  margin-bottom: 12px;
}
.mt {
  margin-top: 10px;
}

.alert-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.console-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  align-items: start;
}

.card-panel {
  box-shadow: var(--shadow-sm);
}

.preview {
  margin-top: 4px;
}

.preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.preview-label {
  font-size: 12px;
  color: var(--ink-3);
}

.raw-hex {
  background: var(--code-bg);
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.6;
  word-break: break-all;
}

.hint {
  font-size: 12px;
  color: var(--ink-3);
  margin-left: 8px;
}

.hint-block {
  margin-top: 8px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--ink-3);
}

.hint-inline {
  font-size: 12px;
  color: var(--ink-3);
}

.note {
  margin-left: 8px;
  font-size: 11px;
  color: var(--ink-3);
}

.offset {
  margin-left: 8px;
  font-size: 11px;
  color: var(--ink-3);
  font-family: var(--mono);
}

@media (max-width: 960px) {
  .console-grid {
    grid-template-columns: 1fr;
  }
}
</style>
