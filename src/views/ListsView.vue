<script setup lang="ts">
import { computed, inject, reactive, ref, watch } from 'vue';
import {
  NAlert,
  NButton,
  NCard,
  NCollapse,
  NCollapseItem,
  NEmpty,
  NProgress,
  NSwitch,
  NTag,
  useMessage,
} from 'naive-ui';
import type { AppTab } from '../App.vue';
import FieldControl from '../components/FieldControl.vue';
import HexDump from '../components/HexDump.vue';
import {
  editableFields,
  recordBase,
  recordLength,
  type MapField,
  type MapTable,
} from '../devices/mapModel';
import { decodeRecord, patchRecord } from '../devices/records';
import { toHex } from '../protocol/bytes';
import { useRadio } from '../stores/radio';

const { state, map, isReady, readRange, writeRange, reboot, settings } = useRadio();
const message = useMessage();
const navigateTo = inject<(tab: AppTab) => void>('navigateTo');

const INTERNAL_LIST_KEYS = new Set([
  'channel_list',
  'flag_list',
  'vfo_glag_list',
  'channel_name_list',
]);

const selectedKey = ref<string | null>(null);
const selectedIndex = ref(0);
const showMeta = ref(false);

interface CachedListTable {
  rows: Uint8Array[];
  values: Record<string, unknown>[];
  original: Record<string, unknown>[];
}

const cache = reactive(new Map<string, CachedListTable>());
const cacheKey = computed(() => `${map.value.model}:${selectedKey.value ?? ''}`);

const listTables = computed<MapTable[]>(() =>
  map.value.tableOrder
    .map((key) => map.value.tables.get(key)!)
    .filter((t) => t && t.kind === 'list' && t.base >= 0 && !INTERNAL_LIST_KEYS.has(t.key)),
);

watch(
  listTables,
  (list) => {
    if (!list.length) {
      selectedKey.value = null;
      return;
    }
    if (!selectedKey.value || !list.some((t) => t.key === selectedKey.value)) {
      selectedKey.value = list[0].key;
      selectedIndex.value = 0;
    }
  },
  { immediate: true },
);

const table = computed<MapTable | null>(() => {
  if (!selectedKey.value) return null;
  return map.value.tables.get(selectedKey.value) ?? null;
});

const fields = computed<MapField[]>(() => (table.value ? editableFields(table.value) : []));
const recLen = computed(() => (table.value ? recordLength(table.value) : 0));
const totalBytes = computed(() => (table.value ? table.value.maxCount * recLen.value : 0));

const currentCache = computed(() => cache.get(cacheKey.value) ?? null);
const currentRowValues = computed<Record<string, unknown>>(() => {
  const hit = currentCache.value;
  if (!hit || selectedIndex.value < 0 || selectedIndex.value >= hit.values.length) return {};
  return hit.values[selectedIndex.value];
});
const currentRowOriginal = computed<Record<string, unknown>>(() => {
  const hit = currentCache.value;
  if (!hit || selectedIndex.value < 0 || selectedIndex.value >= hit.original.length) return {};
  return hit.original[selectedIndex.value];
});
const currentRawBytes = computed<Uint8Array | null>(() => {
  const hit = currentCache.value;
  if (!hit || selectedIndex.value < 0 || selectedIndex.value >= hit.rows.length) return null;
  return hit.rows[selectedIndex.value];
});

function isRowDirty(index: number): boolean {
  const hit = currentCache.value;
  if (!hit || index < 0 || index >= hit.values.length) return false;
  return JSON.stringify(hit.values[index]) !== JSON.stringify(hit.original[index]);
}

const dirtyIndices = computed<number[]>(() => {
  const hit = currentCache.value;
  if (!hit) return [];
  const out: number[] = [];
  for (let i = 0; i < hit.values.length; i++) {
    if (JSON.stringify(hit.values[i]) !== JSON.stringify(hit.original[i])) out.push(i);
  }
  return out;
});

const dirtyFieldSet = computed(() => {
  const s = new Set<string>();
  const cur = currentRowValues.value;
  const orig = currentRowOriginal.value;
  for (const key of Object.keys(cur)) {
    if (JSON.stringify(cur[key]) !== JSON.stringify(orig[key])) s.add(key);
  }
  return s;
});

function isTableCached(key: string): boolean {
  return cache.has(`${map.value.model}:${key}`);
}

watch([selectedKey, () => map.value.model], () => {
  selectedIndex.value = 0;
});

function defaultValueFor(field: MapField): unknown {
  return field.type === 'bool' ? false : field.type === 'int' ? 0 : '';
}

function rowSummary(index: number): string {
  const hit = currentCache.value;
  if (!hit || !hit.values[index]) return '未读取';
  const row = hit.values[index];
  const parts: string[] = [];
  for (const f of fields.value.slice(0, 3)) {
    const v = row[f.key];
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length) parts.push(`${v.length} 项`);
    } else if (typeof v === 'boolean') {
      parts.push(`${f.name || f.key}: ${v ? '开' : '关'}`);
    } else {
      const s = String(v);
      parts.push(s.length > 24 ? `${s.slice(0, 24)}…` : s);
    }
  }
  return parts.length ? parts.join(' · ') : '（空）';
}

function updateField(key: string, value: unknown) {
  const hit = currentCache.value;
  if (!hit || !hit.values[selectedIndex.value]) return;
  hit.values[selectedIndex.value][key] = value;
}

function resetEdits() {
  const hit = currentCache.value;
  if (!hit) return;
  hit.values = JSON.parse(JSON.stringify(hit.original));
}

async function readAll() {
  const t = table.value;
  if (!t || recLen.value <= 0 || t.maxCount <= 0) {
    message.warning('当前列表表无有效结构');
    return;
  }
  try {
    const raw = await readRange(t.base, totalBytes.value, `读取「${t.name}」`);
    const rows: Uint8Array[] = [];
    const valuesList: Record<string, unknown>[] = [];
    for (let i = 0; i < t.maxCount; i++) {
      const slice = raw.slice(i * recLen.value, (i + 1) * recLen.value);
      rows.push(slice);
      const decoded = decodeRecord(map.value, t, slice, i);
      const obj: Record<string, unknown> = {};
      for (const [k, v] of decoded) obj[k] = v.value;
      valuesList.push(obj);
    }
    cache.set(cacheKey.value, {
      rows,
      values: valuesList,
      original: JSON.parse(JSON.stringify(valuesList)),
    });
    selectedIndex.value = 0;
    message.success(`已读取 ${t.maxCount} 条记录（${totalBytes.value} B）`);
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function saveEdits() {
  const t = table.value;
  const hit = currentCache.value;
  if (!t || !hit) {
    message.warning('请先读取该表');
    return;
  }
  const indices = dirtyIndices.value;
  if (!indices.length) {
    message.info('没有修改');
    return;
  }
  const byKey = new Map(fields.value.map((f) => [f.key, f]));
  try {
    for (const idx of indices) {
      let record: Uint8Array = hit.rows[idx].slice();
      const cur = hit.values[idx];
      const orig = hit.original[idx];
      for (const [key, val] of Object.entries(cur)) {
        if (JSON.stringify(val) === JSON.stringify(orig[key])) continue;
        const field = byKey.get(key);
        if (!field) continue;
        record = patchRecord(map.value, t, record, field, val);
      }
      const addr = recordBase(map.value, t, idx);
      await writeRange(addr, record, `写入「${t.name}」#${idx + 1}`);
      hit.rows[idx] = record;
    }
    hit.original = JSON.parse(JSON.stringify(hit.values));
    message.success(`已写入 ${indices.length} 条记录`);
    if (settings.rebootAfterWrite) await reboot();
  } catch (err) {
    message.error((err as Error).message);
  }
}
</script>

<template>
  <div class="view lists-view">
    <n-alert v-if="!isReady" type="info" :bordered="false" class="mb">
      <div class="alert-row">
        <span>设备未就绪</span>
        <n-button size="tiny" type="primary" @click="navigateTo?.('connect')">前往连接 →</n-button>
      </div>
    </n-alert>

    <div class="split-layout">
      <aside class="sidebar">
        <div class="sidebar-head">列表数据</div>
        <div class="sidebar-scroll">
          <button
            v-for="item in listTables"
            :key="item.key"
            type="button"
            class="table-item"
            :class="{ active: selectedKey === item.key }"
            @click="selectedKey = item.key"
          >
            <span class="item-name">{{ item.name }}</span>
            <span class="item-right">
              <span class="item-count mono">{{ item.maxCount }}</span>
              <span v-if="selectedKey === item.key && dirtyIndices.length" class="dot dirty" title="有未写入的修改" />
              <span v-else-if="isTableCached(item.key)" class="dot cached" title="已读取" />
            </span>
          </button>
        </div>
      </aside>

      <div class="detail">
        <n-empty v-if="!table" description="暂无可用列表表" class="empty" />

        <template v-else>
          <n-card size="small" class="detail-header mb">
            <div class="header-stack">
              <div class="title-block">
                <h2 class="table-title">{{ table.name }}</h2>
                <n-tag size="tiny" :bordered="false" class="mono">
                  0x{{ table.base.toString(16).toUpperCase() }}
                </n-tag>
                <span class="bytes-badge mono">{{ table.maxCount }} 条 × {{ recLen }} B（共 {{ totalBytes }} B）</span>
                <n-tag v-if="dirtyIndices.length" size="tiny" type="warning" :bordered="false">
                  {{ dirtyIndices.length }} 条待写入
                </n-tag>
              </div>
              <div class="header-actions">
                <n-button type="primary" size="small" :disabled="!isReady || state.busy" @click="readAll">
                  读取全部
                </n-button>
                <n-button
                  size="small"
                  :disabled="!currentCache || !dirtyIndices.length || state.busy"
                  @click="resetEdits"
                >
                  放弃修改
                </n-button>
                <n-button
                  type="warning"
                  size="small"
                  :disabled="!isReady || !currentCache || !dirtyIndices.length || state.busy"
                  @click="saveEdits"
                >
                  写入修改 ({{ dirtyIndices.length }})
                </n-button>
                <label class="meta-toggle">
                  <n-switch v-model:value="showMeta" size="small" />
                  <span>字段元数据</span>
                </label>
              </div>
            </div>

            <n-progress
              v-if="state.busy && state.progress"
              type="line"
              :percentage="Math.round((state.progress.done / Math.max(1, state.progress.total)) * 100)"
              :height="4"
              :show-indicator="false"
              style="margin-top: 10px"
            />
          </n-card>

          <n-empty
            v-if="!currentCache"
            description="点击上方「读取全部」从设备拉取该列表"
            class="empty"
          />

          <div v-else class="list-workspace">
            <div class="row-picker">
              <div class="picker-head">条目（#1–#{{ table.maxCount }}）</div>
              <div class="picker-scroll">
                <button
                  v-for="idx in table.maxCount"
                  :key="idx"
                  type="button"
                  class="row-item"
                  :class="{ active: selectedIndex === idx - 1, dirty: isRowDirty(idx - 1) }"
                  @click="selectedIndex = idx - 1"
                >
                  <span class="row-idx mono">#{{ idx }}</span>
                  <span class="row-summary">{{ rowSummary(idx - 1) }}</span>
                </button>
              </div>
            </div>

            <div class="row-editor">
              <n-card size="small" class="mb">
                <template #header>
                  <div class="row-editor-head">
                    <span>第 {{ selectedIndex + 1 }} 条</span>
                    <span class="mono addr-hint">
                      0x{{ recordBase(map, table, selectedIndex).toString(16).toUpperCase() }}
                    </span>
                  </div>
                </template>
                <div class="fields-grid">
                  <FieldControl
                    v-for="field in fields"
                    :key="field.key"
                    :map="map"
                    :field="field"
                    :model-value="currentRowValues[field.key] ?? defaultValueFor(field)"
                    :modified="dirtyFieldSet.has(field.key)"
                    :disabled="state.busy"
                    :show-meta="showMeta"
                    @update:model-value="(v) => updateField(field.key, v)"
                  />
                </div>
              </n-card>

              <n-collapse v-if="currentRawBytes">
                <n-collapse-item :title="`原始字节（${currentRawBytes.length} B · ${toHex(currentRawBytes.subarray(0, 8), ' ')}…）`" name="raw">
                  <HexDump :bytes="currentRawBytes" :base="recordBase(map, table, selectedIndex)" />
                </n-collapse-item>
              </n-collapse>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mb {
  margin-bottom: 14px;
}

.alert-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.split-layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.sidebar {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  position: sticky;
  top: 0;
  max-height: calc(100vh - 130px);
  display: flex;
  flex-direction: column;
}

.sidebar-head {
  padding: 10px 14px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
  border-bottom: 1px solid var(--line);
  background: var(--panel-muted);
}

.sidebar-scroll {
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.table-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-2);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.table-item:hover {
  background: var(--panel-muted);
  color: var(--ink);
}

.table-item.active {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.item-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.item-count {
  font-size: 11px;
  color: var(--ink-3);
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.dot.cached {
  background: var(--success);
}

.dot.dirty {
  background: var(--warning);
}

.detail {
  min-width: 0;
}

.header-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.title-block {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.table-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink);
}

.bytes-badge {
  font-size: 11px;
  color: var(--ink-3);
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.meta-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-3);
  cursor: pointer;
  margin-left: auto;
}

.list-workspace {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}

.row-picker {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  max-height: calc(100vh - 260px);
  display: flex;
  flex-direction: column;
}

.picker-head {
  padding: 8px 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
  border-bottom: 1px solid var(--line);
  background: var(--panel-muted);
}

.picker-scroll {
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.row-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--ink-2);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.row-item:hover {
  background: var(--panel-muted);
  color: var(--ink);
}

.row-item.active {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.row-item.dirty {
  border-left: 3px solid var(--warning);
}

.row-idx {
  flex-shrink: 0;
  color: var(--ink-3);
  min-width: 30px;
}

.row-summary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-editor {
  min-width: 0;
}

.row-editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
}

.addr-hint {
  font-size: 11px;
  color: var(--ink-3);
}

.fields-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 12px 16px;
}

.empty {
  padding: 48px 0;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
}

@media (max-width: 960px) {
  .split-layout,
  .list-workspace {
    grid-template-columns: 1fr;
  }
  .sidebar,
  .row-picker {
    position: static;
    max-height: 240px;
  }
}
</style>
