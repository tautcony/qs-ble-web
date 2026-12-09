<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { NButton, NCheckbox, NInput, NSelect, NTag, useMessage } from 'naive-ui';
import { describeType } from '../protocol/opcodes';
import { useRadio, type LogEntry } from '../stores/radio';

const emit = defineEmits<{ (e: 'close'): void }>();

const { state, clearLogs } = useRadio();
const message = useMessage();

const filterDir = ref<'all' | 'tx' | 'rx' | 'info' | 'error'>('all');
const keyword = ref('');
const autoScroll = ref(true);
const expanded = ref<Set<number>>(new Set());
const listRef = ref<HTMLElement | null>(null);

const filtered = computed(() =>
  state.logs.filter((entry) => {
    if (filterDir.value !== 'all' && entry.dir !== filterDir.value) return false;
    if (!keyword.value) return true;
    const k = keyword.value.toLowerCase();
    return (
      entry.message.toLowerCase().includes(k) || (entry.hex ?? '').toLowerCase().includes(k)
    );
  }),
);

watch(
  () => state.logs.length,
  async () => {
    if (!autoScroll.value) return;
    await nextTick();
    if (listRef.value) listRef.value.scrollTop = listRef.value.scrollHeight;
  },
);

function toggle(entry: LogEntry) {
  const set = new Set(expanded.value);
  if (set.has(entry.id)) set.delete(entry.id);
  else set.add(entry.id);
  expanded.value = set;
}

const dirMeta: Record<string, { label: string; type: 'default' | 'success' | 'warning' | 'error' | 'info' }> = {
  tx: { label: 'TX', type: 'info' },
  rx: { label: 'RX', type: 'success' },
  info: { label: '信息', type: 'default' },
  error: { label: '错误', type: 'error' },
};

const dirOptions = [
  { label: '全部', value: 'all' },
  { label: 'TX 发送', value: 'tx' },
  { label: 'RX 接收', value: 'rx' },
  { label: '信息', value: 'info' },
  { label: '错误', value: 'error' },
];

async function copyAll() {
  const text = filtered.value
    .map((e) => `[${e.time}] ${e.dir.toUpperCase()} ${e.message}${e.hex ? `\n    ${e.hex}` : ''}`)
    .join('\n');
  try {
    await navigator.clipboard.writeText(text);
    message.success(`已复制 ${filtered.value.length} 条日志`);
  } catch {
    message.error('复制失败，浏览器未授权剪贴板');
  }
}
</script>

<template>
  <section class="log-panel">
    <header class="panel-head">
      <div class="title">
        通讯日志
        <span class="count mono">{{ state.logs.length }}</span>
      </div>
      <div class="actions">
        <n-select v-model:value="filterDir" :options="dirOptions" size="tiny" style="width: 92px" />
        <n-button size="tiny" quaternary @click="copyAll">复制</n-button>
        <n-button size="tiny" quaternary @click="clearLogs">清空</n-button>
        <n-button size="tiny" quaternary title="收起日志" @click="emit('close')">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </n-button>
      </div>
    </header>

    <div class="toolbar">
      <n-input v-model:value="keyword" size="tiny" placeholder="搜索内容或十六进制…" clearable />
      <n-checkbox v-model:checked="autoScroll" size="small">自动滚动</n-checkbox>
    </div>

    <div ref="listRef" class="log-list">
      <div v-if="!filtered.length" class="empty">
        暂无日志。连接设备后，所有收发帧与状态事件会在此实时记录。
      </div>
      <article
        v-for="entry in filtered"
        :key="entry.id"
        class="log-item"
        :class="[entry.dir, { clickable: !!entry.hex }]"
        @click="entry.hex && toggle(entry)"
      >
        <div class="line">
          <span class="time">{{ entry.time }}</span>
          <n-tag size="tiny" :bordered="false" :type="dirMeta[entry.dir]?.type ?? 'default'">
            {{ dirMeta[entry.dir]?.label ?? entry.dir }}
          </n-tag>
          <span class="msg">{{ entry.message }}</span>
          <span v-if="entry.size" class="size">{{ entry.size }}B</span>
        </div>
        <div v-if="entry.hex" class="hex" :class="{ open: expanded.has(entry.id) }">
          {{ expanded.has(entry.id) ? entry.hex : entry.hex.slice(0, 72) + (entry.hex.length > 72 ? ' …' : '') }}
        </div>
        <div v-if="entry.type !== undefined" class="type-hint">#{{ entry.type }} · {{ describeType(entry.type) }}</div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.log-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--panel);
  min-height: 0;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
}

.title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-1);
  display: flex;
  align-items: center;
  gap: 6px;
}

.count {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--panel-muted);
  border: 1px solid var(--line);
  font-size: 11px;
  color: var(--ink-2);
  font-weight: 500;
}

.actions {
  display: flex;
  gap: 2px;
  align-items: center;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-muted);
}

.log-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.log-item {
  padding: 6px 8px;
  border-radius: 6px;
  border-left: 2px solid transparent;
  transition: background 0.12s;
}

.log-item.tx {
  border-left-color: #60a5fa;
}
.log-item.rx {
  border-left-color: #34d399;
}
.log-item.error {
  border-left-color: #f87171;
  background: rgba(254, 242, 242, 0.5);
}

.log-item.clickable {
  cursor: pointer;
}

.log-item:hover {
  background: var(--hover);
}

.line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
}

.time {
  color: var(--ink-3);
  font-family: var(--mono);
  font-size: 11px;
  flex: 0 0 auto;
}

.msg {
  color: var(--ink-1);
  word-break: break-all;
}

.log-item.error .msg {
  color: var(--danger);
}

.size {
  margin-left: auto;
  color: var(--ink-3);
  font-size: 11px;
  font-family: var(--mono);
  flex-shrink: 0;
}

.hex {
  margin: 4px 0 2px 0;
  padding: 4px 7px;
  background: var(--code-bg);
  border-radius: 5px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--ink-2);
  word-break: break-all;
  line-height: 1.5;
}

.hex.open {
  white-space: normal;
}

.type-hint {
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 2px;
}

.empty {
  color: var(--ink-3);
  font-size: 12px;
  padding: 24px 12px;
  line-height: 1.6;
  text-align: center;
}
</style>
