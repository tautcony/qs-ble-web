<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import {
  NAlert,
  NButton,
  NCard,
  NDescriptions,
  NDescriptionsItem,
  NProgress,
  NSelect,
  NSpace,
  NTag,
  useMessage,
} from 'naive-ui';
import type { AppTab } from '../App.vue';
import {
  buildBackupJson,
  channelsFromDump,
  channelsToCsv,
  countActive,
  dumpSlice,
  settingsFromDump,
} from '../devices/backup';
import { FLASH } from '../devices/memoryMap';
import { useRadio } from '../stores/radio';
import { downloadBytes, downloadText, timeStamp } from '../utils/download';
import { formatBytes, formatDuration, sha256Hex } from '../utils/sha256';

const { state, map, isReady, readFlash, cancelTransfer } = useRadio();
const message = useMessage();
const navigateTo = inject<(tab: AppTab) => void>('navigateTo');

interface ScopeOption {
  label: string;
  value: 'full' | 'params';
  start: number;
  length: number;
}

const SCOPE_OPTIONS: ScopeOption[] = [
  { label: '整片 2 MB（0x000000–0x1FEFFF，约 2 MiB）', value: 'full', start: 0, length: FLASH.readableSize },
  { label: '参数与信道区（0x000000–0x023FFF，144 KiB）', value: 'params', start: 0, length: 0x24000 },
];

const scope = ref<'full' | 'params'>('full');
const currentScope = computed(() => SCOPE_OPTIONS.find((o) => o.value === scope.value)!);
const scopeSelectOptions = SCOPE_OPTIONS.map((o) => ({ label: o.label, value: o.value }));

interface DumpState {
  start: number;
  data: Uint8Array;
  sha256: string;
  at: Date;
  elapsedSec: number;
}

const dump = ref<DumpState | null>(null);
const calibration = ref<{ data: Uint8Array; sha256: string; at: Date } | null>(null);
const readingCal = ref(false);
const verifyName = ref('');
const verifyHash = ref('');
const verifyMatched = ref<boolean | null>(null);

const progress = computed(() => state.progress);
const progressPct = computed(() => {
  const p = progress.value;
  if (!p) return 0;
  return Math.min(100, Math.round((p.done / Math.max(1, p.total)) * 100));
});
const speedText = computed(() => {
  const p = progress.value;
  if (!p?.bytesPerSec) return '—';
  return `${(p.bytesPerSec / 1024).toFixed(1)} KiB/s`;
});
const etaText = computed(() => {
  const p = progress.value;
  if (!p?.bytesPerSec || p.done >= p.total) return '—';
  return formatDuration((p.total - p.done) / p.bytesPerSec);
});
const reading = computed(() => state.busy && !!progress.value);

const dumpChannels = computed(() => (dump.value ? channelsFromDump(map.value, dump.value) : []));
const activeChannels = computed(() => countActive(dumpChannels.value));
const dumpSettings = computed(() => (dump.value ? settingsFromDump(map.value, dump.value) : {}));
const settingsTableCount = computed(() => Object.keys(dumpSettings.value).length);
const canExportChannelSheets = computed(() => {
  const d = dump.value;
  if (!d) return false;
  const table = map.value.tables.get('channel_list');
  if (!table) return false;
  return dumpSlice(d, table.base, 1) !== null;
});

function hexAddr(v: number): string {
  return `0x${v.toString(16).toUpperCase().padStart(6, '0')}`;
}

async function readBackup() {
  const target = currentScope.value;
  try {
    const started = performance.now();
    const data = await readFlash(target.start, target.length, '读取整片备份');
    const elapsedSec = (performance.now() - started) / 1000;
    const sha = await sha256Hex(data);
    dump.value = { start: target.start, data, sha256: sha, at: new Date(), elapsedSec };
    verifyMatched.value = null;
    message.success(`备份完成：${formatBytes(data.length)}（SHA-256 ${sha.slice(0, 12)}…）`);
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function readCalibration() {
  readingCal.value = true;
  try {
    const data = await readFlash(FLASH.calibrationBase, FLASH.calibrationSize, '读取校准区');
    const sha = await sha256Hex(data);
    calibration.value = { data, sha256: sha, at: new Date() };
    message.success(`校准区已读取（${FLASH.calibrationSize} B）`);
  } catch (err) {
    message.error((err as Error).message);
  } finally {
    readingCal.value = false;
  }
}

function exportBin() {
  if (!dump.value) return;
  downloadBytes(`uvk10_${map.value.model}_flash_${timeStamp(dump.value.at)}.bin`, dump.value.data);
}

function exportCalibration() {
  if (!calibration.value) return;
  downloadBytes(`uvk10_${map.value.model}_calibration_${timeStamp(calibration.value.at)}.bin`, calibration.value.data);
}

function exportCsv() {
  if (!dump.value) return;
  const rows = dumpChannels.value;
  if (!rows.length) {
    message.warning('当前备份不包含信道区');
    return;
  }
  // \uFEFF：让 Excel 按 UTF-8 识别中文名称
  downloadText(
    `uvk10_${map.value.model}_channels_${timeStamp(dump.value.at)}.csv`,
    `\uFEFF${channelsToCsv(rows)}`,
    'text/csv;charset=utf-8',
  );
}

function exportJson() {
  if (!dump.value) return;
  const json = buildBackupJson(map.value, dump.value, {
    firmware: state.handshake?.version ?? '未知',
    exportedAt: dump.value.at.toISOString(),
    sha256: dump.value.sha256,
    device: state.info?.deviceName,
  });
  downloadText(`uvk10_${map.value.model}_settings_${timeStamp(dump.value.at)}.json`, json, 'application/json');
}

async function onVerifyFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  verifyName.value = file.name;
  verifyHash.value = '';
  verifyMatched.value = null;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = await sha256Hex(bytes);
    verifyHash.value = hash;
    if (dump.value) {
      verifyMatched.value = hash === dump.value.sha256;
      message.info(
        verifyMatched.value
          ? `与当前备份一致（${formatBytes(bytes.length)}）`
          : `与当前备份不一致（文件 ${formatBytes(bytes.length)}）`,
      );
    }
  } catch (err) {
    message.error(`读取文件失败：${(err as Error).message}`);
  } finally {
    input.value = '';
  }
}

async function copyHash(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    message.success('已复制');
  } catch {
    message.error('复制失败，浏览器拒绝了剪贴板访问');
  }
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

    <div class="grid">
      <n-card size="small" class="card-panel">
        <template #header>
          <div class="card-head">
            <span>整片 Flash 备份</span>
            <n-tag v-if="dump" size="tiny" type="success" :bordered="false">{{ formatBytes(dump.data.length) }}</n-tag>
          </div>
        </template>

        <n-space vertical :size="10">
          <n-select v-model:value="scope" :options="scopeSelectOptions" size="small" :disabled="reading" />
          <n-space :size="8" align="center">
            <n-button type="primary" size="small" :disabled="!isReady || reading" :loading="reading" @click="readBackup">
              {{ dump ? '重新读取' : '开始读取' }}
            </n-button>
            <n-button size="small" quaternary :disabled="!reading" @click="cancelTransfer">取消</n-button>
          </n-space>

          <div v-if="progress" class="progress-box">
            <n-progress
              type="line"
              :percentage="progressPct"
              :height="6"
              :show-indicator="false"
              processing
            />
            <div class="progress-meta mono">
              <span>{{ formatBytes(progress.done) }} / {{ formatBytes(progress.total) }}</span>
              <span>{{ progressPct }}% · {{ speedText }} · 剩余 {{ etaText }}</span>
            </div>
          </div>

          <n-descriptions v-if="dump" :column="1" size="small" bordered label-placement="left" class="meta-table">
            <n-descriptions-item label="范围">
              <span class="mono">{{ hexAddr(dump.start) }} + {{ formatBytes(dump.data.length) }}</span>
            </n-descriptions-item>
            <n-descriptions-item label="耗时">
              <span class="mono">{{ formatDuration(dump.elapsedSec) }}</span>
            </n-descriptions-item>
            <n-descriptions-item label="SHA-256">
              <span class="mono hash" :title="dump.sha256" @click="copyHash(dump.sha256)">{{ dump.sha256 }}</span>
            </n-descriptions-item>
            <n-descriptions-item label="解析结果">
              有效信道 <strong class="mono">{{ activeChannels }}</strong> 条 ·
              参数表 <strong class="mono">{{ settingsTableCount }}</strong> 张
            </n-descriptions-item>
          </n-descriptions>

          <n-space v-if="dump" :size="8" wrap>
            <n-button size="small" @click="exportBin">导出整片 .bin</n-button>
            <n-button size="small" :disabled="!canExportChannelSheets" @click="exportCsv">导出信道 .csv</n-button>
            <n-button size="small" :disabled="!canExportChannelSheets" @click="exportJson">导出参数 .json</n-button>
          </n-space>
        </n-space>
      </n-card>
    </div>

    <div class="grid mt">
      <n-card size="small" class="card-panel">
        <template #header>
          <div class="card-head">
            <span>校准区（4 KiB 只读）</span>
            <n-tag size="tiny" :bordered="false" class="mono">0x020000</n-tag>
          </div>
        </template>
        <n-space :size="8" align="center" wrap>
          <n-button size="small" :disabled="!isReady || readingCal" :loading="readingCal" @click="readCalibration">
            读取 4 KiB
          </n-button>
          <n-button size="small" :disabled="!calibration" @click="exportCalibration">导出 .bin</n-button>
        </n-space>
        <div v-if="calibration" class="hash-line mono">
          {{ formatBytes(calibration.data.length) }} · {{ calibration.sha256.slice(0, 24) }}…
        </div>
      </n-card>

      <n-card size="small" class="card-panel">
        <template #header>
          <div class="card-head">
            <span>本地文件校验</span>
            <n-tag size="tiny" :bordered="false">SHA-256</n-tag>
          </div>
        </template>
        <n-space :size="8" align="center" wrap>
          <label class="file-btn">
            <input type="file" accept=".bin,.json,application/octet-stream" @change="onVerifyFile" />
            <span>选择文件…</span>
          </label>
          <n-tag v-if="verifyMatched === true" size="small" type="success" :bordered="false">与当前备份一致</n-tag>
          <n-tag v-else-if="verifyMatched === false" size="small" type="error" :bordered="false">不一致</n-tag>
        </n-space>
        <div v-if="verifyName" class="hash-line mono">
          {{ verifyName }}<br />
          {{ verifyHash }}
        </div>
      </n-card>
    </div>
  </div>
</template>

<style scoped>
.mb {
  margin-bottom: 12px;
}
.mt {
  margin-top: 16px;
}

.alert-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}


.grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}

.card-panel {
  box-shadow: var(--shadow-sm);
}

.card-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.progress-box {
  margin-top: 4px;
}

.progress-meta {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin-top: 6px;
  font-size: 11px;
  color: var(--ink-3);
  flex-wrap: wrap;
}

.meta-table {
  margin-top: 4px;
}

.hash {
  word-break: break-all;
  cursor: pointer;
  color: var(--ink-2);
}

.hash-line {
  margin-top: 10px;
  font-size: 11px;
  line-height: 1.7;
  color: var(--ink-3);
  word-break: break-all;
}


.file-btn {
  display: inline-flex;
  align-items: center;
  padding: 5px 14px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  font-size: 13px;
  color: var(--ink-2);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}

.file-btn:hover {
  border-color: var(--line-strong);
  color: var(--ink-1);
}

.file-btn input {
  display: none;
}

@media (min-width: 1000px) {
  .grid.mt {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
