<script setup lang="ts">
import { computed, inject, reactive, ref, shallowRef, watch } from 'vue';
import {
  NAlert,
  NButton,
  NCard,
  NCollapse,
  NCollapseItem,
  NEmpty,
  NInput,
  NProgress,
  NSwitch,
  NTag,
  useMessage,
} from 'naive-ui';
import type { AppTab } from '../App.vue';
import FieldControl from '../components/FieldControl.vue';
import HexDump from '../components/HexDump.vue';
import LocationPushCard from '../components/LocationPushCard.vue';
import { editableFields, fieldAddress, tableClusters, type MapField, type MapTable } from '../devices/mapModel';
import { runtimeStateRegionFor } from '../devices/memoryMap';
import { decodeClusters, patchClusterField, type FieldCluster } from '../devices/records';
import { useRadio } from '../stores/radio';

const { state, map, isReady, readRanges, writeRange, finishWrite } = useRadio();
const message = useMessage();
const navigateTo = inject<(tab: AppTab) => void>('navigateTo');

const selectedKey = ref<string | null>(null);
const keyword = ref('');
const showMeta = ref(false);
const loaded = shallowRef<FieldCluster[] | null>(null);
const values = ref<Record<string, unknown>>({});
const original = ref<Record<string, unknown>>({});

interface CachedTable {
  segments: FieldCluster[];
  values: Record<string, unknown>;
  original: Record<string, unknown>;
}
const cache = reactive(new Map<string, CachedTable>());
const cacheKey = computed(() => `${map.value.model}:${selectedKey.value ?? ''}`);

const structTables = computed(() =>
  map.value.tableOrder
    .map((key) => map.value.tables.get(key)!)
    .filter((t) => t && t.kind === 'struct' && t.addr !== null),
);

interface NavGroup {
  key: string;
  name: string;
  tables: MapTable[];
}

const navGroups = computed<NavGroup[]>(() => {
  const used = new Set<string>();
  const list: NavGroup[] = [];
  for (const [index, group] of map.value.groups.entries()) {
    const tables = group.tableKeys
      .map((key) => map.value.tables.get(key))
      .filter((t): t is MapTable => !!t && t.kind === 'struct' && t.addr !== null);
    tables.forEach((t) => used.add(t.key));
    if (tables.length) list.push({ key: `group-${index}`, name: group.name, tables });
  }
  const rest = structTables.value.filter((t) => !used.has(t.key));
  if (rest.length) {
    list.push({ key: 'group-ungrouped', name: '其他参数', tables: rest });
  }
  return list;
});

watch(
  structTables,
  (list) => {
    if (!list.length) {
      selectedKey.value = null;
      return;
    }
    if (!selectedKey.value || !list.some((t) => t.key === selectedKey.value)) {
      selectedKey.value = list[0].key;
    }
  },
  { immediate: true },
);

const table = computed<MapTable | null>(() => {
  if (!selectedKey.value) return null;
  return map.value.tables.get(selectedKey.value) ?? null;
});

const fields = computed<MapField[]>(() => {
  if (!table.value) return [];
  const list = editableFields(table.value);
  const k = keyword.value.trim().toLowerCase();
  if (!k) return list;
  return list.filter(
    (f) => f.name.toLowerCase().includes(k) || f.key.toLowerCase().includes(k) || (f.readFormat ?? '').includes(k),
  );
});

const clusters = computed(() => (table.value ? tableClusters(map.value, table.value) : []));
const totalBytes = computed(() => clusters.value.reduce((n, c) => n + c.length, 0));

/** 字段落在运行时状态区时返回该区名称，参数页按只读处理。 */
function readOnlyLabel(field: MapField): string | null {
  const t = table.value;
  if (!t) return null;
  const len = field.length ?? 0;
  if (len <= 0) return null;
  const region = runtimeStateRegionFor(fieldAddress(map.value, t, field, 0), len);
  return region ? region.label : null;
}

const hasReadOnlyFields = computed(() => {
  const t = table.value;
  if (!t) return false;
  return editableFields(t).some((f) => readOnlyLabel(f) !== null);
});

const dirtyKeys = computed(() => {
  const changed: string[] = [];
  for (const key of Object.keys(values.value)) {
    if (JSON.stringify(values.value[key]) !== JSON.stringify(original.value[key])) changed.push(key);
  }
  return changed;
});

const dirtySet = computed(() => new Set(dirtyKeys.value));

function isTableCached(key: string): boolean {
  return cache.has(`${map.value.model}:${key}`);
}

watch([selectedKey, () => map.value.model], () => {
  const hit = cache.get(cacheKey.value);
  loaded.value = hit?.segments ?? null;
  values.value = hit ? { ...hit.values } : {};
  original.value = hit ? { ...hit.original } : {};
});

function defaultValueFor(field: MapField): unknown {
  return field.type === 'bool' ? false : field.type === 'int' ? 0 : '';
}

function resetEdits() {
  values.value = JSON.parse(JSON.stringify(original.value));
}

async function readTable() {
  const t = table.value;
  if (!t || !clusters.value.length) {
    message.warning('请先选择参数表');
    return;
  }
  try {
    const chunks = await readRanges(clusters.value, `读取「${t.name}」`);
    const segments: FieldCluster[] = clusters.value.map((segment, i) => ({
      ...segment,
      data: chunks[i],
    }));
    const decoded = decodeClusters(map.value, t, segments);
    const obj: Record<string, unknown> = {};
    for (const [key, value] of decoded) obj[key] = value.value;
    values.value = obj;
    original.value = JSON.parse(JSON.stringify(obj));
    loaded.value = segments;
    cache.set(cacheKey.value, {
      segments,
      values: { ...obj },
      original: JSON.parse(JSON.stringify(obj)),
    });
    message.success(`已读取 ${totalBytes.value} B / ${Object.keys(obj).length} 个字段`);
  } catch (err) {
    message.error((err as Error).message);
  }
}

async function saveTable() {
  const t = table.value;
  const segments = loaded.value;
  if (!t || !segments) {
    message.warning('请先读取该表');
    return;
  }
  const changed = dirtyKeys.value;
  if (!changed.length) {
    message.info('没有修改');
    return;
  }
  const touched = new Set<FieldCluster>();
  const byKey = new Map(editableFields(t).map((f) => [f.key, f]));
  const skipped: string[] = [];
  for (const key of changed) {
    const field = byKey.get(key);
    if (!field) continue;
    if (readOnlyLabel(field)) {
      skipped.push(field.name || field.key);
      continue;
    }
    const segment = patchClusterField(map.value, t, segments, field, values.value[key]);
    if (segment) touched.add(segment);
  }
  if (!touched.size) {
    message.warning(
      skipped.length ? `「${skipped.join('、')}」是运行时状态，参数页不写入` : '没有可写入的字段',
    );
    return;
  }
  try {
    for (const segment of touched) {
      await writeRange(segment.start, segment.data, `写入「${t.name}」`);
    }
    original.value = JSON.parse(JSON.stringify(values.value));
    cache.set(cacheKey.value, {
      segments,
      values: { ...values.value },
      original: JSON.parse(JSON.stringify(values.value)),
    });
    message.success(`已写入 ${changed.length - skipped.length} 个字段（${touched.size} 段）`);
    await finishWrite();
  } catch (err) {
    message.error((err as Error).message);
  }
}
</script>

<template>
  <div class="view settings-view">
    <n-alert v-if="!isReady" type="info" :bordered="false" class="mb">
      <div class="alert-row">
        <span>设备未就绪</span>
        <n-button size="tiny" type="primary" @click="navigateTo?.('connect')">前往连接 →</n-button>
      </div>
    </n-alert>

    <div class="split-layout">
      <aside class="sidebar">
        <div class="sidebar-head">参数分类</div>
        <div class="sidebar-scroll">
          <div v-for="group in navGroups" :key="group.key" class="nav-group">
            <div class="group-title">{{ group.name }}</div>
            <button
              v-for="item in group.tables"
              :key="item.key"
              type="button"
              class="table-item"
              :class="{ active: selectedKey === item.key }"
              @click="selectedKey = item.key"
            >
              <span class="item-name">{{ item.name }}</span>
              <span class="item-right">
                <span v-if="selectedKey === item.key && dirtyKeys.length" class="dot dirty" title="有未写入的修改" />
                <span v-else-if="isTableCached(item.key)" class="dot cached" title="已读取" />
              </span>
            </button>
          </div>
        </div>
      </aside>

      <div class="detail">
        <n-empty v-if="!table" description="暂无可用参数表" class="empty" />

        <template v-else>
          <n-card size="small" class="detail-header mb">
            <div class="header-stack">
              <div class="title-block">
                <h2 class="table-title">{{ table.name }}</h2>
                <n-tag v-if="clusters.length" size="tiny" :bordered="false" class="mono">
                  0x{{ clusters[0].start.toString(16).toUpperCase() }} · {{ totalBytes }} B · {{ fields.length }} 字段
                </n-tag>
                <n-tag size="tiny" :type="loaded ? 'success' : 'default'" :bordered="false">
                  {{ loaded ? '已载入' : '未读取' }}
                </n-tag>
              </div>

              <div class="header-actions">
                <n-input v-model:value="keyword" size="small" placeholder="过滤字段…" clearable style="width: 180px" />
                <label class="meta-toggle">
                  <n-switch v-model:value="showMeta" size="small" />
                  <span>元信息</span>
                </label>
                <span class="action-spacer" />
                <n-button type="primary" size="small" :disabled="!isReady" :loading="state.busy" @click="readTable">
                  {{ loaded ? '重新读取' : '读取整表' }}
                </n-button>
                <n-button
                  size="small"
                  quaternary
                  :disabled="!dirtyKeys.length"
                  @click="resetEdits"
                >
                  撤销
                </n-button>
                <n-button
                  type="warning"
                  size="small"
                  :disabled="!isReady || !loaded || !dirtyKeys.length"
                  :loading="state.busy"
                  @click="saveTable"
                >
                  写入修改 ({{ dirtyKeys.length }})
                </n-button>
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

          <n-alert v-if="!loaded" type="default" :bordered="false" class="mb">
            <div class="alert-row">
              <span>参数表未读取（只读）</span>
              <n-button size="tiny" type="primary" :disabled="!isReady" :loading="state.busy" @click="readTable">
                读取「{{ table.name }}」
              </n-button>
            </div>
          </n-alert>

          <n-alert v-else-if="hasReadOnlyFields" type="warning" :bordered="false" class="mb readonly-note">
            本表含 <strong>A/B 屏实时槽位（0x015000）</strong>：属于运行时状态，字段按只读显示，参数页不会写入。
          </n-alert>

          <n-card size="small" class="form-card mb">
            <div v-if="!fields.length" class="empty-filter">没有匹配「{{ keyword }}」的字段</div>
            <div v-else class="field-grid">
              <FieldControl
                v-for="field in fields"
                :key="field.key"
                :map="map"
                :field="field"
                :model-value="values[field.key] ?? defaultValueFor(field)"
                :disabled="!loaded || readOnlyLabel(field) !== null"
                :modified="dirtySet.has(field.key)"
                :show-meta="showMeta"
                @update:model-value="(v) => (values = { ...values, [field.key]: v })"
              />
            </div>
          </n-card>

          <LocationPushCard v-if="table.key === 'basic_settings'" />

          <n-card v-if="loaded" size="small" class="form-card">
            <n-collapse>
              <n-collapse-item :title="`原始字节快照（${loaded.length} 段）`" name="hex">
                <div v-for="segment in loaded" :key="segment.start" class="segment">
                  <div class="seg-head mono">0x{{ segment.start.toString(16).toUpperCase() }} · {{ segment.length }} B</div>
                  <HexDump :bytes="segment.data" :base-addr="segment.start" :max-rows="8" />
                </div>
              </n-collapse-item>
            </n-collapse>
          </n-card>
        </template>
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

.split-layout {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.sidebar {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
  position: sticky;
  top: 0;
}

.sidebar-head {
  padding: 10px 14px;
  font-size: 12px;
  font-weight: 700;
  color: var(--ink-2);
  border-bottom: 1px solid var(--line);
  background: var(--panel-muted);
}

.sidebar-scroll {
  max-height: calc(100vh - 200px);
  overflow-y: auto;
  padding: 8px;
}

.nav-group + .nav-group {
  margin-top: 10px;
}

.group-title {
  padding: 4px 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--ink-3);
  letter-spacing: 0.02em;
}

.table-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--ink-2);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s, color 0.12s;
}

.table-item:hover {
  background: var(--hover);
  color: var(--ink-1);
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

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
}
.dot.cached {
  background: var(--success);
}
.dot.dirty {
  background: var(--warning);
}

.detail-header {
  position: relative;
  overflow: hidden;
}

.edge-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
}

.detail-header,
.form-card {
  box-shadow: var(--shadow-sm);
}

.header-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.header-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.action-spacer {
  flex: 1;
}

.title-block {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.table-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--ink-1);
}

.meta-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--ink-2);
  cursor: pointer;
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 14px 18px;
}

.empty-filter {
  text-align: center;
  padding: 28px;
  color: var(--ink-3);
  font-size: 12px;
}

.seg-head {
  font-size: 11px;
  color: var(--ink-3);
  margin-bottom: 6px;
}

.segment + .segment {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
}

.empty {
  padding: 48px 0;
}

@media (max-width: 860px) {
  .split-layout {
    grid-template-columns: 1fr;
  }
  .sidebar {
    position: static;
  }
  .sidebar-scroll {
    max-height: 220px;
  }
}
</style>
