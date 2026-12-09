<script setup lang="ts">
import { computed, ref } from 'vue';
import { NInputNumber, NSwitch, NTag } from 'naive-ui';
import { frequencyCodec } from '../devices/codecs';
import { toHex } from '../protocol/bytes';

const props = defineProps<{
  modelValue: unknown;
  byteLength: number;
  fieldKey: string;
  disabled?: boolean;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>();

const onlyNonEmpty = ref(false);

const count = computed(() => Math.floor(props.byteLength / 8));

function parseHexBytes(val: unknown, len: number): Uint8Array {
  const out = new Uint8Array(len).fill(0xff);
  if (typeof val !== 'string' || !val.trim()) return out;
  const cleaned = val.replace(/[^0-9a-fA-F]/g, '');
  const n = Math.min(len, Math.floor(cleaned.length / 2));
  for (let i = 0; i < n; i++) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const rawBytes = computed(() => parseHexBytes(props.modelValue, props.byteLength));

interface FreqSlot {
  index: number;
  label: string;
  freq: number | null;
}

const slots = computed<FreqSlot[]>(() => {
  const buf = rawBytes.value;
  const list: FreqSlot[] = [];
  for (let i = 0; i < count.value; i++) {
    const decoded = frequencyCodec.decode(buf.subarray(i * 8, i * 8 + 4));
    list.push({
      index: i,
      label: i === 0 ? 'VF0' : `CH ${i}`,
      freq: typeof decoded.value === 'number' ? decoded.value : null,
    });
  }
  return list;
});

const filledCount = computed(() => slots.value.filter((s) => s.freq !== null).length);

const visibleSlots = computed(() =>
  onlyNonEmpty.value ? slots.value.filter((s) => s.freq !== null) : slots.value,
);

function hintRange(key: string): string {
  if (key === 'fmFrequencyGroups') return 'FM 88–108 MHz';
  if (key === 'lwFrequencyGroups') return 'LW 长波';
  if (key === 'mwFrequencyGroups') return 'MW 中波';
  if (key === 'swFrequencyGroups') return 'SW 短波';
  return '';
}

function updateSlot(index: number, val: number | null) {
  const next = rawBytes.value.slice();
  const base = index * 8;
  if (val === null || Number.isNaN(val)) {
    next.fill(0xff, base, base + 4);
  } else {
    const encoded = frequencyCodec.encode(val, 4);
    next.set(encoded.subarray(0, 4), base);
  }
  emit('update:modelValue', toHex(next, ' '));
}
</script>

<template>
  <div class="freq-groups-box">
    <div class="fg-toolbar">
      <div class="fg-stats">
        <n-tag size="tiny" :bordered="false">共 {{ count }} 项</n-tag>
        <n-tag size="tiny" :bordered="false" type="info">已设 {{ filledCount }} 项</n-tag>
        <span v-if="hintRange(fieldKey)" class="fg-hint">{{ hintRange(fieldKey) }}</span>
      </div>
      <label class="fg-filter">
        <n-switch v-model:value="onlyNonEmpty" size="small" />
        <span>仅看非空</span>
      </label>
    </div>

    <div class="fg-grid">
      <div v-for="slot in visibleSlots" :key="slot.index" class="fg-item">
        <span class="fg-label mono">{{ slot.label }}</span>
        <n-input-number
          :value="slot.freq"
          :disabled="disabled"
          size="tiny"
          :precision="5"
          :step="0.05"
          :min="0"
          :max="2000"
          :show-button="false"
          clearable
          placeholder="空"
          style="width: 100%"
          @update:value="(v) => updateSlot(slot.index, v)"
        >
          <template #suffix>MHz</template>
        </n-input-number>
      </div>
    </div>
  </div>
</template>

<style scoped>
.freq-groups-box {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel-muted);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.fg-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.fg-stats {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.fg-hint {
  font-size: 11px;
  color: var(--ink-3);
}

.fg-filter {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-3);
  cursor: pointer;
}

.fg-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
  gap: 8px 10px;
  max-height: 340px;
  overflow-y: auto;
  padding-right: 4px;
}

.fg-item {
  display: flex;
  align-items: center;
  gap: 6px;
}

.fg-label {
  font-size: 11px;
  color: var(--ink-3);
  min-width: 42px;
  flex-shrink: 0;
}
</style>
