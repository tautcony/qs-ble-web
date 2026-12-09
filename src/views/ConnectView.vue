<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import {
  NAlert,
  NButton,
  NCard,
  NCheckbox,
  NCollapse,
  NCollapseItem,
  NDescriptions,
  NDescriptionsItem,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NSpace,
  NTag,
  useMessage,
} from 'naive-ui';
import type { AppTab } from '../App.vue';
import { toHex } from '../protocol/bytes';
import { useRadio } from '../stores/radio';
import { WebBluetoothTransport } from '../transport/webBluetooth';

const { state, settings, isReady, map, connect, disconnect, handshake, diagnose } = useRadio();
const message = useMessage();
const navigateTo = inject<(tab: AppTab) => void>('navigateTo');

const supported = WebBluetoothTransport.isSupported();
const connectKind = ref<'ble' | 'mock'>(supported ? 'ble' : 'mock');

const protocolOptions: { id: 'K8' | 'K82'; label: string; sub: string }[] = [
  { id: 'K8', label: 'K8', sub: 'UV-K10 Pro' },
  { id: 'K82', label: 'K82', sub: 'K82 协议' },
];

const statusText = computed(() => {
  switch (state.status) {
    case 'idle':
      return '未连接';
    case 'connecting':
      return '连接中…';
    case 'connected':
      return '已连接（未握手）';
    case 'ready':
      return '就绪';
    case 'error':
      return '连接错误';
  }
  return state.status;
});

const statusType = computed(() => {
  if (state.status === 'ready') return 'success';
  if (state.status === 'error') return 'error';
  if (state.status === 'connecting') return 'warning';
  return 'default';
});

const channelMax = computed(() => map.value.tables.get('channel_list')?.maxCount ?? 0);

async function doConnect() {
  try {
    await connect(connectKind.value);
    message.success(`已连接：${state.info?.deviceName ?? ''}`);
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function doHandshake() {
  try {
    await handshake();
    message.success('握手完成');
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function doDisconnect() {
  await disconnect();
  message.info('已断开');
}

async function doDiagnose() {
  try {
    await diagnose();
    message.info('诊断完成，详见右上角「日志」');
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function copyHex(bytes: Uint8Array) {
  try {
    await navigator.clipboard.writeText(toHex(bytes, ' '));
    message.success('已复制');
  } catch {
    message.error('复制失败');
  }
}
</script>

<template>
  <div class="view connect-view">
    <n-alert v-if="!supported" type="warning" :bordered="false" class="mb">
      当前浏览器不支持 Web Bluetooth（需桌面版 Chrome / Edge，localhost 或 HTTPS）；可使用「模拟设备」。
    </n-alert>

    <div class="connect-grid">
      <div class="col-left">
        <n-card size="small" title="连接配置" class="card-panel">
          <div class="section">
            <div class="field-label">电台协议</div>
            <div class="seg-grid">
              <button
                v-for="p in protocolOptions"
                :key="p.id"
                type="button"
                class="seg-card"
                :class="{ active: state.protocol === p.id }"
                @click="state.protocol = p.id"
              >
                <span class="seg-title mono">{{ p.label }}</span>
                <span class="seg-sub">{{ p.sub }}</span>
              </button>
            </div>
          </div>

          <div class="section">
            <div class="field-label">传输方式</div>
            <div class="seg-grid">
              <button
                type="button"
                class="seg-card col"
                :class="{ active: connectKind === 'ble', disabled: !supported }"
                :disabled="!supported"
                @click="connectKind = 'ble'"
              >
                <div class="seg-title">Web Bluetooth</div>
                <div class="seg-desc">浏览器蓝牙直连</div>
              </button>
              <button
                type="button"
                class="seg-card col"
                :class="{ active: connectKind === 'mock' }"
                @click="connectKind = 'mock'"
              >
                <div class="seg-title">模拟设备</div>
                <div class="seg-desc">本地内存仿真</div>
              </button>
            </div>
          </div>

          <div class="action-bar">
            <n-button
              type="primary"
              size="medium"
              :loading="state.status === 'connecting'"
              class="primary-cta"
              @click="doConnect"
            >
              {{ connectKind === 'ble' ? '选择并连接蓝牙设备' : '连接模拟设备' }}
            </n-button>
            <n-space v-if="state.info" :size="8" class="sub-actions">
              <n-button size="small" @click="doHandshake">重新握手</n-button>
              <n-button size="small" @click="doDiagnose">链路诊断</n-button>
              <n-button size="small" quaternary type="error" @click="doDisconnect">断开连接</n-button>
            </n-space>
          </div>

          <n-alert v-if="state.lastError" type="error" :bordered="false" class="mt">
            {{ state.lastError }}
          </n-alert>

          <n-collapse class="adv-collapse">
            <n-collapse-item title="高级连接参数" name="adv">
              <n-form label-placement="left" label-width="110" size="small">
                <template v-if="connectKind === 'ble'">
                  <n-form-item label="名称前缀">
                    <n-input
                      v-model:value="settings.namePrefix"
                      placeholder="留空显示全部，如 UV-K10"
                    />
                  </n-form-item>
                  <n-form-item label="列出全部设备">
                    <n-checkbox v-model:checked="settings.acceptAll">不限制 GATT Service</n-checkbox>
                  </n-form-item>
                </template>

                <n-form-item label="单帧超时下限">
                  <n-input-number v-model:value="settings.timeoutMs" :min="500" :max="8000" :step="100" style="width: 140px">
                    <template #suffix>ms</template>
                  </n-input-number>
                  <span class="hint">读 ≥2.5 s · 写 ≥3 s · 握手 ≥3.5 s</span>
                </n-form-item>
                <n-form-item label="重试次数">
                  <n-input-number v-model:value="settings.retries" :min="0" :max="10" style="width: 140px">
                    <template #suffix>次</template>
                  </n-input-number>
                </n-form-item>
                <n-form-item label="重试退避">
                  <n-input-number v-model:value="settings.retryDelayMs" :min="0" :max="2000" :step="50" style="width: 140px">
                    <template #suffix>ms</template>
                  </n-input-number>
                </n-form-item>
              </n-form>
            </n-collapse-item>
          </n-collapse>
        </n-card>
      </div>

      <div class="col-right">
        <n-card size="small" class="card-panel mb">
          <template #header>
            <div class="card-head-row">
              <span>设备会话</span>
              <n-tag :type="statusType" size="small" :bordered="false">{{ statusText }}</n-tag>
            </div>
          </template>

          <div class="summary-grid">
            <div class="summary-item">
              <div class="s-label">设备名称</div>
              <div class="s-val">{{ state.info?.deviceName ?? '未连接' }}</div>
            </div>
            <div class="summary-item">
              <div class="s-label">协议 / 版本</div>
              <div class="s-val mono">{{ state.protocol }} · {{ state.handshake?.version ?? '—' }}</div>
            </div>
            <div class="summary-item">
              <div class="s-label">信道容量 / 载荷</div>
              <div class="s-val mono">
                {{ channelMax }} CH · {{ state.handshake ? `${state.handshake.raw.length} B` : '—' }}
              </div>
            </div>
          </div>

          <div v-if="isReady" class="next-cta">
            <n-space :size="8">
              <n-button type="primary" size="small" @click="navigateTo?.('channels')">
                信道管理 →
              </n-button>
              <n-button size="small" @click="navigateTo?.('settings')">
                参数设置 →
              </n-button>
            </n-space>
          </div>
        </n-card>

        <n-card v-if="state.info" size="small" class="card-panel">
          <n-collapse>
            <n-collapse-item title="链路特征与 GATT 详情" name="link">
              <n-descriptions :column="1" label-placement="left" size="small" bordered>
                <n-descriptions-item label="Service">
                  <span class="mono">{{ state.info.serviceUuid ?? '—' }}</span>
                </n-descriptions-item>
                <n-descriptions-item label="写特征">
                  <span class="mono">{{ state.info.writeCharUuid ?? '—' }}</span>
                </n-descriptions-item>
                <n-descriptions-item label="通知特征">
                  <span class="mono">{{ (state.info.notifyCharUuids ?? []).join(', ') || '—' }}</span>
                </n-descriptions-item>
              </n-descriptions>

              <div v-if="state.info.characters?.length" class="chars">
                <div v-for="c in state.info.characters" :key="c.uuid" class="char-row">
                  <span class="mono k">{{ c.uuid }}</span>
                  <span class="v">{{ c.properties.join(' · ') || '—' }}</span>
                </div>
              </div>
            </n-collapse-item>

            <n-collapse-item v-if="state.handshake" title="握手原始报文" name="handshake">
              <div class="sub-head">
                <span>可打印字符串</span>
              </div>
              <div class="kv-list mb">
                <div v-for="s in state.handshake.strings" :key="s.offset" class="kv">
                  <span class="k">+{{ s.offset }}</span>
                  <span class="v mono">{{ s.text }}</span>
                </div>
                <div v-if="!state.handshake.strings.length" class="hint">无 ≥4 字节可打印片段</div>
              </div>

              <div class="sub-head">
                <span>u32 候选（2 字节对齐）</span>
              </div>
              <div class="word-grid mb">
                <div v-for="w in state.handshake.words" :key="w.offset" class="word">
                  <span class="w-offset">+{{ w.offset }}</span>
                  <span class="w-hex">{{ w.hex }}</span>
                  <span class="w-dec">{{ w.value }}</span>
                </div>
              </div>

              <div class="sub-head">
                <span>原始载荷</span>
                <n-button size="tiny" quaternary @click="copyHex(state.handshake.raw)">复制</n-button>
              </div>
              <div class="raw-hex mono">{{ toHex(state.handshake.raw, ' ') }}</div>
            </n-collapse-item>
          </n-collapse>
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
  margin-top: 12px;
}

.connect-grid {
  display: grid;
  grid-template-columns: minmax(340px, 460px) minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.card-panel {
  box-shadow: var(--shadow-sm);
}

.section {
  margin-bottom: 16px;
}

.field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
  margin-bottom: 6px;
}

.seg-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.seg-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  text-align: left;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--panel-muted);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}

.seg-card.col {
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 2px;
  padding: 10px 12px;
}

.seg-card:hover:not(:disabled) {
  border-color: var(--line-strong);
  background: var(--panel);
}

.seg-card.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  box-shadow: 0 0 0 1px var(--accent);
}

.seg-card.disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.seg-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-1);
}

.seg-sub,
.seg-desc {
  font-size: 11px;
  color: var(--ink-2);
}

.action-bar {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.primary-cta {
  width: 100%;
  font-weight: 600;
}

.sub-actions {
  justify-content: flex-start;
}

.adv-collapse {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}

.card-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.summary-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding: 10px 12px;
  background: var(--panel-muted);
  border: 1px solid var(--line);
  border-radius: 8px;
}

.s-label {
  font-size: 11px;
  color: var(--ink-3);
}

.s-val {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-1);
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.next-cta {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  display: flex;
  justify-content: flex-end;
}

.sub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
  margin-bottom: 6px;
}

.kv-list,
.word-grid {
  display: grid;
  gap: 4px;
  font-size: 12px;
}

.word-grid {
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 6px 8px;
}

.kv {
  display: flex;
  gap: 8px;
}

.word {
  display: grid;
  grid-template-columns: 34px 1fr;
  grid-template-rows: auto auto;
  font-family: var(--mono);
  white-space: nowrap;
  padding: 4px 6px;
  border-radius: 5px;
  background: var(--code-bg);
}

.w-offset {
  grid-row: 1 / span 2;
  color: var(--ink-3);
  align-self: center;
}
.w-hex {
  color: var(--ink-1);
  font-size: 12px;
}
.w-dec {
  color: var(--ink-3);
  font-size: 10px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.k {
  color: var(--ink-3);
  min-width: 32px;
}
.v {
  color: var(--ink-1);
  word-break: break-all;
}

.raw-hex {
  background: var(--code-bg);
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.6;
  word-break: break-all;
  color: var(--ink-1);
}

.chars {
  margin-top: 8px;
  display: grid;
  gap: 3px;
  font-size: 12px;
}

.char-row {
  display: grid;
  grid-template-columns: 90px 1fr;
  gap: 8px;
  padding: 3px 8px;
  border-radius: 4px;
  background: var(--code-bg);
}

.hint {
  font-size: 12px;
  color: var(--ink-3);
}

@media (max-width: 860px) {
  .connect-grid {
    grid-template-columns: 1fr;
  }
  .summary-grid {
    grid-template-columns: 1fr;
  }
}
</style>
