<script setup lang="ts">
import { computed, h, inject, ref, shallowRef, watch } from 'vue';
import {
  NAlert,
  NButton,
  NCard,
  NCheckbox,
  NDataTable,
  NDrawer,
  NDrawerContent,
  NEmpty,
  NInput,
  NInputNumber,
  NProgress,
  NSpace,
  NSwitch,
  NTag,
  useMessage,
  type DataTableColumns,
} from 'naive-ui';
import type { AppTab } from '../App.vue';
import FieldControl from '../components/FieldControl.vue';
import { enumOptions, editableFields, flagByteAddress, type MapField, type MapTable } from '../devices/mapModel';
import {
  channelAttrByte,
  decodeRecord,
  defaultRecord,
  isErasedRecord,
  patchRecord,
  summarizeChannel,
  type ChannelSummary,
} from '../devices/records';
import { decodeGb2312 } from '../protocol/gb2312';
import { useRadio } from '../stores/radio';

const { state, map, isReady, readRange, writeRange, reboot, finishWrite, settings } = useRadio();
const message = useMessage();
const navigateTo = inject<(tab: AppTab) => void>('navigateTo');

const startIndex = ref(1);
const endIndex = ref(16);
const rows = shallowRef<ChannelSummary[]>([]);
const records = new Map<number, Uint8Array>();
/** 0x011000 属性字节：index → 频段号 0..6，空槽 0xFF */
const attrs = new Map<number, number>();
const dirty = ref<Set<number>>(new Set());
/** 名称单独成表的机型（K82：channel_name_list @0x0F50） */
const externalNames = new Map<number, string>();

const keyword = ref('');
const hideEmpty = ref(false);
const showMeta = ref(false);

const channelTable = computed(() => map.value.tables.get('channel_list') as MapTable | undefined);
const recordSize = computed(() => channelTable.value?.byteSize || 64);
const maxCount = computed(() => channelTable.value?.maxCount ?? 999);
const fields = computed<MapField[]>(() =>
  channelTable.value ? editableFields(channelTable.value) : [],
);

const presets = computed(() => {
  const max = maxCount.value;
  return [
    { label: '1–16', from: 1, to: Math.min(16, max) },
    { label: '1–32', from: 1, to: Math.min(32, max) },
    { label: '1–64', from: 1, to: Math.min(64, max) },
    { label: '1–128', from: 1, to: Math.min(128, max) },
  ];
});

function applyPreset(from: number, to: number) {
  startIndex.value = from;
  endIndex.value = to;
}

const filteredRows = computed(() => {
  const k = keyword.value.trim().toLowerCase();
  return rows.value.filter((r) => {
    if (hideEmpty.value && r.empty) return false;
    if (!k) return true;
    const ch = String(r.index + 1).padStart(3, '0');
    const name = (r.name || '').toLowerCase();
    const rx = r.rx !== null ? r.rx.toFixed(5) : '';
    const tx = r.tx !== null ? r.tx.toFixed(5) : '';
    return ch.includes(k) || name.includes(k) || rx.includes(k) || tx.includes(k);
  });
});

const validCount = computed(() => rows.value.filter((r) => !r.empty).length);
/** 属性为 0xFF 但记录区仍有频率的槽位数 */
const ghostCount = computed(() => rows.value.filter((r) => r.empty && r.rx !== null).length);

const editOpen = ref(false);
const editIndex = ref(0);
const editValues = ref<Record<string, unknown>>({});
const editBaseValues = ref<Record<string, unknown>>({});
const editOriginal = ref<Uint8Array | null>(null);
const editCurrent = ref<Uint8Array | null>(null);

const loadedIndices = computed(() => rows.value.map((r) => r.index));
const currentPosInLoaded = computed(() => loadedIndices.value.indexOf(editIndex.value));
const hasPrevChannel = computed(() => currentPosInLoaded.value > 0);
const hasNextChannel = computed(
  () => currentPosInLoaded.value >= 0 && currentPosInLoaded.value < loadedIndices.value.length - 1,
);

function freqText(v: number | null): string {
  return v === null || v === 0 ? '—' : v.toFixed(5);
}

function enumLabel(field: MapField | undefined, value: number | null): string {
  if (!field || value === null) return '—';
  const opts = enumOptions(map.value, field);
  return opts?.find((o) => o.value === value)?.label ?? String(value);
}

function fieldByKey(key: string): MapField | undefined {
  return fields.value.find((f) => f.key === key);
}

const columns = computed<DataTableColumns<ChannelSummary>>(() => [
  {
    title: 'CH',
    key: 'index',
    width: 68,
    render: (row) =>
      h('span', { class: 'ch-num mono' }, String(row.index + 1).padStart(3, '0')),
  },
  {
    title: '名称',
    key: 'name',
    width: 140,
    ellipsis: { tooltip: true },
    render: (row) =>
      h('span', { class: 'name-cell' }, [
        row.name ? h('span', { class: 'ch-name' }, row.name) : h('span', { class: 'dim' }, '（空）'),
        dirty.value.has(row.index)
          ? h(NTag, { size: 'tiny', type: 'warning', bordered: false, style: 'margin-left:6px' }, () => '已改')
          : null,
      ]),
  },
  {
    title: '接收频率',
    key: 'rx',
    width: 112,
    render: (row) => h('span', { class: 'mono freq-cell' }, freqText(row.rx)),
  },
  {
    title: '发射频率',
    key: 'tx',
    width: 112,
    render: (row) => h('span', { class: 'mono freq-cell' }, freqText(row.tx)),
  },
  {
    title: '差频',
    key: 'diff',
    width: 96,
    render: (row) => h('span', { class: 'mono' }, row.diff ? row.diff.toFixed(5) : '—'),
  },
  {
    title: '方向',
    key: 'direction',
    width: 68,
    render: (row) => enumLabel(fieldByKey('frequency_difference_direction'), row.direction),
  },
  {
    title: '带宽',
    key: 'bandwidth',
    width: 78,
    render: (row) => {
      const label = enumLabel(fieldByKey('bandwidth'), row.bandwidth);
      return label === '—'
        ? h('span', { class: 'dim' }, '—')
        : h(NTag, { size: 'tiny', bordered: false }, () => label);
    },
  },
  {
    title: '功率',
    key: 'power',
    width: 78,
    render: (row) => {
      const label = enumLabel(fieldByKey('power'), row.power);
      if (label === '—') return h('span', { class: 'dim' }, '—');
      const type = label.includes('高') ? 'error' : label.includes('中') ? 'warning' : 'info';
      return h(NTag, { size: 'tiny', bordered: false, type }, () => label);
    },
  },
  {
    title: '解调',
    key: 'demod',
    width: 68,
    render: (row) => enumLabel(fieldByKey('demode'), row.demod),
  },
  {
    title: '扫描表',
    key: 'scanList',
    width: 72,
    render: (row) => (row.scanList === null ? '—' : String(row.scanList)),
  },
  {
    title: '频段',
    key: 'attr',
    width: 64,
    render: (row) =>
      h('span', { class: row.attr === 0xff ? 'dim mono' : 'mono' }, attrLabel(row.attr)),
  },
  {
    title: '',
    key: 'actions',
    width: 68,
    fixed: 'right',
    render: (row) =>
      h(
        NButton,
        {
          size: 'tiny',
          quaternary: true,
          type: 'primary',
          onClick: (e: MouseEvent) => {
            e.stopPropagation();
            openEdit(row.index);
          },
        },
        () => '编辑',
      ),
  },
]);

function rowClassName(row: ChannelSummary): string {
  const classes: string[] = [];
  if (dirty.value.has(row.index)) classes.push('row-dirty');
  if (row.empty) classes.push('row-empty');
  return classes.join(' ');
}

function rowProps(row: ChannelSummary) {
  return {
    style: 'cursor: pointer',
    onClick: () => openEdit(row.index),
  };
}

function rebuildRows() {
  const table = channelTable.value;
  if (!table) return;
  const list: ChannelSummary[] = [];
  for (const [index, record] of Array.from(records.entries()).sort((a, b) => a[0] - b[0])) {
    const values = decodeRecord(map.value, table, record, index);
    const summary = summarizeChannel(index, values, record);
    const external = externalNames.get(index);
    if (external) summary.name = external;
    const attr = attrs.get(index);
    if (attr !== undefined) {
      summary.attr = attr;
      // 属性字节 0xFF 的槽位标记为空
      if (attr === 0xff) summary.empty = true;
    }
    list.push(summary);
  }
  rows.value = list;
}

function attrLabel(attr: number | null): string {
  if (attr === null) return '—';
  if (attr === 0xff) return '空';
  return attr <= 6 ? `F${attr + 1}` : `0x${attr.toString(16).toUpperCase()}`;
}

async function readChannels() {
  const table = channelTable.value;
  if (!table || table.addr === null) return;
  const from = Math.max(1, Math.min(startIndex.value, endIndex.value));
  const to = Math.max(startIndex.value, endIndex.value);
  const count = Math.min(to, table.maxCount) - from + 1;
  if (count <= 0) {
    message.warning('信道范围无效');
    return;
  }
  try {
    const base = table.addr + (from - 1) * recordSize.value;
    const data = await readRange(base, count * recordSize.value, `读取信道 ${from}-${to}`);
    records.clear();
    for (let i = 0; i < count; i++) {
      records.set(from - 1 + i, data.slice(i * recordSize.value, (i + 1) * recordSize.value));
    }
    dirty.value = new Set();
    externalNames.clear();
    attrs.clear();
    rebuildRows();

    // 0x011000 信道属性表：每条 1 字节，0xFF 为空槽
    const flagAddr = flagByteAddress(map.value, table, from - 1);
    if (flagAddr !== null) {
      const flags = await readRange(flagAddr, count, `读取信道属性 ${from}-${to}`);
      for (let i = 0; i < count; i++) attrs.set(from - 1 + i, flags[i]);
      rebuildRows();
    }

    // K82 等机型名称单独存放，需要额外读一次名称表
    const nameTable = map.value.tables.get('channel_name_list');
    if (nameTable && nameTable.kind === 'list' && nameTable.base) {
      const names = await readRange(
        nameTable.base + (from - 1) * nameTable.byteSize,
        count * nameTable.byteSize,
        `读取信道名 ${from}-${to}`,
      );
      for (let i = 0; i < count; i++) {
        const name = decodeGb2312(names.slice(i * nameTable.byteSize, (i + 1) * nameTable.byteSize));
        if (name) externalNames.set(from - 1 + i, name);
      }
      rebuildRows();
    }
    message.success(`已读取 ${count} 条信道（${data.length} B${flagAddr !== null ? ' + 属性表' : ''}）`);
  } catch (err) {
    message.error((err as Error).message);
  }
}

function openEdit(index: number) {
  const table = channelTable.value;
  const record = records.get(index);
  if (!table || !record) return;
  // 空槽编辑时以字段默认值作为起点
  const work = isErasedRecord(record) ? defaultRecord(map.value, table) : record;
  const decoded = decodeRecord(map.value, table, work, index);
  const values: Record<string, unknown> = {};
  for (const [key, value] of decoded) values[key] = value.value;
  editValues.value = values;
  editBaseValues.value = JSON.parse(JSON.stringify(values));
  editOriginal.value = work.slice();
  editCurrent.value = work.slice();
  editIndex.value = index;
  editOpen.value = true;
}

function stepEdit(delta: -1 | 1) {
  const pos = currentPosInLoaded.value + delta;
  const nextIdx = loadedIndices.value[pos];
  if (nextIdx !== undefined) openEdit(nextIdx);
}

function isFieldModified(key: string): boolean {
  return JSON.stringify(editValues.value[key]) !== JSON.stringify(editBaseValues.value[key]);
}

function onFieldChange(field: MapField, value: unknown) {
  editValues.value = { ...editValues.value, [field.key]: value };
  const table = channelTable.value;
  if (!table || !editCurrent.value) return;
  editCurrent.value = patchRecord(map.value, table, editCurrent.value, field, value);
}

function saveEdit(writeNow: boolean) {
  const table = channelTable.value;
  const current = editCurrent.value;
  if (!table || !current) return;
  records.set(editIndex.value, current.slice());
  const nextDirty = new Set(dirty.value);
  nextDirty.add(editIndex.value);
  dirty.value = nextDirty;
  rebuildRows();
  editOpen.value = false;
  if (writeNow) void writeDirty([editIndex.value]);
}

async function writeDirty(only?: number[]) {
  const table = channelTable.value;
  if (!table || table.addr === null) return;
  const targets = only ?? Array.from(dirty.value);
  if (!targets.length) {
    message.info('没有需要写入的修改');
    return;
  }
  const base = table.addr;
  const writeFlag = table.flag && !table.flag.ignoreWrite;
  let ok = 0;
  try {
    for (const index of targets) {
      const record = records.get(index);
      if (!record) continue;
      await writeRange(base + index * recordSize.value, record, `写入信道 ${index + 1}`);
      // 同步写入 0x011000 属性字节（频段号，空槽 0xFF）
      if (writeFlag) {
        const values = decodeRecord(map.value, table, record, index);
        const rx = values.get('receiveFrequency')?.value;
        const attr = channelAttrByte(typeof rx === 'number' ? rx : null);
        const attrAddr = flagByteAddress(map.value, table, index);
        if (attrAddr !== null) {
          await writeRange(attrAddr, Uint8Array.of(attr), `写入信道 ${index + 1} 属性`);
          attrs.set(index, attr);
        }
      }
      ok++;
    }
    const nextDirty = new Set(dirty.value);
    targets.forEach((i) => nextDirty.delete(i));
    dirty.value = nextDirty;
    rebuildRows();
    message.success(`已写入 ${ok} 条信道${writeFlag ? '（含属性字节）' : ''}`);
    await finishWrite();
    if (settings.rebootAfterWrite) message.info('已发送重启指令，电台将重新启动');
  } catch (err) {
    message.error(`写入中断（成功 ${ok} 条）：${(err as Error).message}`);
  }
}

watch(channelTable, () => {
  records.clear();
  attrs.clear();
  rows.value = [];
  dirty.value = new Set();
});
</script>

<template>
  <div class="view">
    <n-alert v-if="!isReady" type="info" :bordered="false" class="mb">
      <div class="alert-row">
        <span>设备未就绪</span>
        <n-button size="tiny" type="primary" @click="navigateTo?.('connect')">前往连接 →</n-button>
      </div>
    </n-alert>

    <n-card size="small" class="toolbar-card mb">
      <div class="toolbar-top">
        <div class="range-group">
          <span class="label">信道范围</span>
          <n-input-number v-model:value="startIndex" :min="1" :max="maxCount" size="small" style="width: 96px" />
          <span class="dim">—</span>
          <n-input-number v-model:value="endIndex" :min="1" :max="maxCount" size="small" style="width: 96px" />
          <div class="preset-chips">
            <button
              v-for="p in presets"
              :key="p.label"
              type="button"
              class="chip"
              :class="{ active: startIndex === p.from && endIndex === p.to }"
              @click="applyPreset(p.from, p.to)"
            >
              {{ p.label }}
            </button>
          </div>
          <n-button type="primary" size="small" :disabled="!isReady" :loading="state.busy" @click="readChannels">
            读取信道
          </n-button>
        </div>

        <div class="write-group">
          <n-button
            size="small"
            type="warning"
            :disabled="!isReady || !dirty.size"
            :loading="state.busy"
            @click="writeDirty()"
          >
            写入修改 ({{ dirty.size }})
          </n-button>
          <n-button size="small" :disabled="!isReady" @click="reboot">重启电台</n-button>
          <n-checkbox v-model:checked="settings.rebootAfterWrite" size="small">写入后自动重启</n-checkbox>
        </div>
      </div>

      <div class="toolbar-bottom">
        <div class="filter-group">
          <n-input
            v-model:value="keyword"
            size="small"
            placeholder="搜索信道号、名称或频率…"
            clearable
            style="width: 220px"
          />
          <n-checkbox v-model:checked="hideEmpty" size="small">隐藏空信道</n-checkbox>
        </div>
        <div class="stats-group">
          <span>单条 <strong class="mono">{{ recordSize }}B</strong> · 上限 <strong class="mono">{{ maxCount }}</strong></span>
          <span v-if="rows.length" class="sep">·</span>
          <span v-if="rows.length">
            已载入 <strong class="mono">{{ rows.length }}</strong> 条（有效 <strong class="mono">{{ validCount }}</strong> 条）
          </span>
          <span v-if="ghostCount" class="sep">·</span>
          <span v-if="ghostCount" class="ghost-hint">
            <strong class="mono">{{ ghostCount }}</strong> 条属性为 0xFF（空槽）
          </span>
        </div>
      </div>

      <n-progress
        v-if="state.progress"
        class="edge-progress"
        type="line"
        :percentage="Math.round((state.progress.done / Math.max(1, state.progress.total)) * 100)"
        :height="3"
        :border-radius="0"
        :show-indicator="false"
        processing
      />
    </n-card>

    <n-card size="small" class="table-card" content-style="padding: 0">
      <n-empty
        v-if="!rows.length"
        description="暂无信道数据"
        class="empty-state"
      >
        <template #extra>
          <n-button size="small" type="primary" :disabled="!isReady" :loading="state.busy" @click="readChannels">
            立即读取 {{ startIndex }}–{{ endIndex }}
          </n-button>
        </template>
      </n-empty>

      <n-data-table
        v-else
        :columns="columns"
        :data="filteredRows"
        :row-key="(row: ChannelSummary) => row.index"
        :row-class-name="rowClassName"
        :row-props="rowProps"
        size="small"
        :bordered="false"
        :single-line="false"
        :max-height="560"
        virtual-scroll
        :scroll-x="960"
      />
    </n-card>

    <n-drawer v-model:show="editOpen" :width="540" placement="right">
      <n-drawer-content closable>
        <template #header>
          <div class="drawer-head">
            <div class="drawer-title">
              <span class="mono">CH-{{ String(editIndex + 1).padStart(3, '0') }}</span>
              <span v-if="editValues.name" class="drawer-name">{{ editValues.name }}</span>
              <n-tag v-if="dirty.has(editIndex)" size="tiny" type="warning" :bordered="false">草稿已改</n-tag>
            </div>
            <div class="drawer-nav">
              <n-button size="tiny" quaternary :disabled="!hasPrevChannel" @click="stepEdit(-1)">← 上一条</n-button>
              <n-button size="tiny" quaternary :disabled="!hasNextChannel" @click="stepEdit(1)">下一条 →</n-button>
            </div>
          </div>
        </template>

        <div class="drawer-subbar">
          <span class="dim">共 {{ fields.length }} 项参数</span>
          <label class="meta-toggle">
            <n-switch v-model:value="showMeta" size="small" />
            <span>字段元信息</span>
          </label>
        </div>

        <div class="drawer-grid">
          <FieldControl
            v-for="field in fields"
            :key="field.key"
            :map="map"
            :field="field"
            :model-value="editValues[field.key]"
            :modified="isFieldModified(field.key)"
            :show-meta="showMeta"
            @update:model-value="(v) => onFieldChange(field, v)"
          />
        </div>

        <template #footer>
          <n-space justify="space-between" style="width: 100%">
            <n-button quaternary @click="editOpen = false">取消</n-button>
            <n-space>
              <n-button type="primary" @click="saveEdit(false)">暂存草稿</n-button>
              <n-button type="warning" :disabled="!isReady" @click="saveEdit(true)">保存并写入电台</n-button>
            </n-space>
          </n-space>
        </template>
      </n-drawer-content>
    </n-drawer>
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

.toolbar-card {
  position: relative;
  overflow: hidden;
}

.edge-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
}

.toolbar-card,
.table-card {
  box-shadow: var(--shadow-sm);
}

.toolbar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}

.range-group,
.write-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.preset-chips {
  display: inline-flex;
  gap: 4px;
}

.chip {
  border: 1px solid var(--line);
  background: var(--panel-muted);
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
}

.chip:hover {
  border-color: var(--line-strong);
  color: var(--ink-1);
}

.chip.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.toolbar-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

.filter-group {
  display: flex;
  align-items: center;
  gap: 12px;
}

.stats-group {
  font-size: 12px;
  color: var(--ink-3);
}

.stats-group strong {
  color: var(--ink-2);
  font-weight: 600;
}

.sep {
  margin: 0 6px;
}

.ghost-hint {
  color: var(--warning);
}

.label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}

.dim {
  color: var(--ink-3);
  font-size: 12px;
}

.empty-state {
  padding: 56px 16px;
}

:deep(.ch-num) {
  font-weight: 600;
  color: var(--ink-2);
}

:deep(.ch-name) {
  font-weight: 500;
  color: var(--ink-1);
}

:deep(.freq-cell) {
  color: var(--ink-1);
}

:deep(.row-empty td) {
  opacity: 0.55;
}

:deep(.row-dirty td) {
  background: rgba(255, 251, 235, 0.85) !important;
}

:deep(.row-dirty td:first-child) {
  box-shadow: inset 3px 0 0 var(--warning);
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
}

.drawer-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.drawer-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink-1);
}

.drawer-nav {
  display: flex;
  gap: 4px;
}

.drawer-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line);
}

.meta-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-2);
  cursor: pointer;
}

.drawer-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 14px;
}

@media (max-width: 600px) {
  .drawer-grid {
    grid-template-columns: 1fr;
  }
}
</style>
