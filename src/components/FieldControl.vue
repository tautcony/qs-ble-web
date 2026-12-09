<script setup lang="ts">
import { computed } from 'vue';
import { NInput, NInputNumber, NSelect, NSwitch, NTag, NTooltip } from 'naive-ui';
import { enumOptions, type DeviceMap, type MapField } from '../devices/mapModel';
import { codecOf } from '../devices/records';
import FrequencyGroupsControl from './FrequencyGroupsControl.vue';
import OpenImageControl from './OpenImageControl.vue';

const props = defineProps<{
  map: DeviceMap;
  field: MapField;
  modelValue: unknown;
  disabled?: boolean;
  modified?: boolean;
  showMeta?: boolean;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', value: unknown): void }>();

const codec = computed(() => codecOf(props.field));
const options = computed(() => enumOptions(props.map, props.field));
const length = computed(() => props.field.length ?? 1);
const label = computed(() => props.field.name || props.field.key);
const isFrequency = computed(() => props.field.readFormat === 'k8FrequencyRead');
const isFrequency100khz = computed(() => props.field.readFormat === 'frequencyRead100khz');
const isHex = computed(() => codec.value.kind === 'hex');
const isOpenImage = computed(() => props.field.key === 'openImage');
const isFrequencyGroups = computed(() =>
  ['fmFrequencyGroups', 'lwFrequencyGroups', 'mwFrequencyGroups', 'swFrequencyGroups'].includes(props.field.key),
);

function update(value: unknown) {
  emit('update:modelValue', value);
}

function onListInput(text: string) {
  const nums = text
    .split(/[,\s]+/)
    .map((s) => parseInt(s, 10))
    .filter((n) => !Number.isNaN(n));
  update(nums);
}

const listText = computed(() => {
  const v = props.modelValue;
  return Array.isArray(v) ? v.join(', ') : '';
});
</script>

<template>
  <div v-if="codec.kind === 'bool'" class="field-bool" :class="{ modified, disabled }">
    <div class="field-bool-info">
      <span v-if="modified" class="mod-dot" title="已修改" />
      <n-tooltip trigger="hover" :disabled="showMeta">
        <template #trigger>
          <span class="field-label">{{ label }}</span>
        </template>
        <span class="mono">{{ field.key }} · {{ length }}B</span>
      </n-tooltip>
      <span v-if="showMeta" class="field-meta-inline mono">{{ length }}B</span>
    </div>
    <n-switch
      :value="Boolean(modelValue)"
      :disabled="disabled"
      size="small"
      @update:value="update"
    />
  </div>

  <div v-else class="field-control" :class="{ modified }">
    <div class="field-head">
      <span class="field-title">
        <span v-if="modified" class="mod-dot" title="已修改" />
        <n-tooltip trigger="hover" :disabled="showMeta">
          <template #trigger>
            <span class="field-label">{{ label }}</span>
          </template>
          <span class="mono">{{ field.key }} · {{ length }}B{{ field.readFormat ? ` · ${field.readFormat}` : '' }}</span>
        </n-tooltip>
      </span>
      <span v-if="showMeta" class="field-meta">
        <n-tag size="tiny" :bordered="false">{{ length }}B</n-tag>
        <n-tag v-if="field.readFormat" size="tiny" :bordered="false" type="info">
          {{ field.readFormat }}
        </n-tag>
        <n-tag v-if="field.name === ''" size="tiny" type="warning" :bordered="false">{{ field.key }}</n-tag>
      </span>
    </div>

    <OpenImageControl
      v-if="isOpenImage"
      :model-value="modelValue"
      :disabled="disabled"
      @update:model-value="update"
    />

    <FrequencyGroupsControl
      v-else-if="isFrequencyGroups"
      :model-value="modelValue"
      :byte-length="length"
      :field-key="field.key"
      :disabled="disabled"
      @update:model-value="update"
    />

    <n-select
      v-else-if="options && codec.kind === 'number'"
      :value="typeof modelValue === 'number' ? modelValue : 0"
      :options="options.map((o) => ({ label: o.label, value: o.value }))"
      :disabled="disabled"
      size="small"
      filterable
      @update:value="update"
    />

    <n-input-number
      v-else-if="codec.kind === 'number' && (isFrequency || isFrequency100khz)"
      :value="typeof modelValue === 'number' ? modelValue : 0"
      :disabled="disabled"
      size="small"
      :precision="isFrequency100khz ? 1 : 5"
      :step="isFrequency100khz ? 0.1 : 0.0125"
      :min="0"
      :max="2000"
      style="width: 100%"
      @update:value="update"
    >
      <template #suffix>MHz</template>
    </n-input-number>

    <n-input-number
      v-else-if="codec.kind === 'number'"
      :value="typeof modelValue === 'number' ? modelValue : 0"
      :disabled="disabled"
      size="small"
      :min="0"
      style="width: 100%"
      @update:value="update"
    />

    <n-input
      v-else-if="codec.kind === 'list'"
      :value="listText"
      :disabled="disabled"
      size="small"
      placeholder="信道号，逗号分隔"
      @update:value="onListInput"
    />

    <n-input
      v-else
      :value="typeof modelValue === 'string' ? modelValue : ''"
      :disabled="disabled"
      size="small"
      :maxlength="field.maxLength"
      show-count
      :class="{ mono: isHex }"
      :placeholder="isHex ? '十六进制字节，空格分隔' : ''"
      @update:value="update"
    />
  </div>
</template>

<style scoped>
.field-control {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 2px 0;
  min-width: 0;
}

.field-control:has(.open-image-box),
.field-control:has(.freq-groups-box) {
  grid-column: 1 / -1;
}

.field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 20px;
}

.field-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-2);
  line-height: 1.3;
}

.field-control.modified .field-label,
.field-bool.modified .field-label {
  color: var(--warning);
  font-weight: 600;
}

.mod-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--warning);
  flex-shrink: 0;
}

.field-meta {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.field-meta-inline {
  font-size: 11px;
  color: var(--ink-3);
}

.field-bool {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--panel-muted);
  min-height: 38px;
  transition: border-color 0.15s, background 0.15s;
}

.field-bool.modified {
  border-color: #fcd34d;
  background: var(--warning-soft);
}

.field-bool.disabled {
  opacity: 0.65;
}

.field-bool-info {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mono :deep(input) {
  font-family: var(--mono);
  letter-spacing: 0.04em;
}
</style>
