<script setup lang="ts">
import { computed } from 'vue';
import { hexDump } from '../protocol/bytes';

const props = withDefaults(
  defineProps<{ bytes: Uint8Array | null; baseAddr?: number; maxRows?: number }>(),
  { baseAddr: 0, maxRows: 512, bytes: null },
);

const rows = computed(() => (props.bytes ? hexDump(props.bytes, props.baseAddr).slice(0, props.maxRows) : []));
const truncated = computed(() => (props.bytes ? props.bytes.length > props.maxRows * 16 : false));

function addrText(offset: number): string {
  return offset.toString(16).toUpperCase().padStart(6, '0');
}
</script>

<template>
  <div class="hexdump">
    <div v-if="!bytes || !bytes.length" class="empty">无数据</div>
    <template v-else>
      <div v-for="row in rows" :key="row.offset" class="hex-row">
        <span class="addr">{{ addrText(row.offset) }}</span>
        <span class="hex">{{ row.hex.padEnd(48, ' ') }}</span>
        <span class="ascii">{{ row.ascii }}</span>
      </div>
      <div v-if="truncated" class="empty">… 仅显示前 {{ maxRows * 16 }} 字节</div>
    </template>
  </div>
</template>

<style scoped>
.hexdump {
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.55;
  overflow-x: auto;
  white-space: pre;
}
.hex-row {
  display: flex;
  gap: 10px;
}
.addr {
  color: var(--ink-3);
  flex: 0 0 auto;
}
.hex {
  color: var(--ink-1);
  flex: 0 0 auto;
}
.ascii {
  color: var(--ink-2);
}
.empty {
  color: var(--ink-3);
  font-size: 12px;
  padding: 4px 0;
}
</style>
