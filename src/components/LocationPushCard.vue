<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { NButton, NCard, NInputNumber, NSelect, NSwitch, NTag, useMessage } from 'naive-ui';
import { encodeAprsFixedPosDms } from '../protocol/messages';
import { useRadio } from '../stores/radio';

const { state, isReady, sendLocation } = useRadio();
const message = useMessage();

const lat = ref<number>(31.2304);
const lon = ref<number>(121.4737);
const altitude = ref<number>(0);

const locating = ref(false);
const autoSync = ref(false);
const intervalSec = ref<number>(30);
const lastPushedAt = ref<string>('');
const pushCount = ref(0);

let timer: ReturnType<typeof setInterval> | null = null;

const intervalOptions = [
  { label: '每 10 秒', value: 10 },
  { label: '每 30 秒', value: 30 },
  { label: '每 60 秒', value: 60 },
  { label: '每 300 秒', value: 300 },
];

const dmsPreview = computed(() => {
  const latH = lat.value < 0 ? 'S' : 'N';
  const lonH = lon.value < 0 ? 'W' : 'E';
  const latDms = encodeAprsFixedPosDms(lat.value);
  const lonDms = encodeAprsFixedPosDms(lon.value);
  return `${latH} ${latDms} · ${lonH} ${lonDms}`;
});

function stopTimer() {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function fetchBrowserLocation() {
  if (!navigator.geolocation) {
    message.error('当前浏览器不支持 Geolocation 定位');
    return;
  }
  locating.value = true;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      locating.value = false;
      lat.value = Number(pos.coords.latitude.toFixed(6));
      lon.value = Number(pos.coords.longitude.toFixed(6));
      altitude.value = pos.coords.altitude !== null ? Math.round(pos.coords.altitude) : 0;
      message.success('已获取当前浏览器定位');
    },
    (err) => {
      locating.value = false;
      message.error(`获取定位失败：${err.message}`);
    },
    { enableHighAccuracy: true, timeout: 10000 },
  );
}

async function pushOnce() {
  if (!isReady.value) {
    message.warning('设备未就绪');
    return;
  }
  if (state.protocol !== 'K8') {
    message.warning('仅 K8 协议支持推送定位');
    return;
  }
  try {
    await sendLocation(lat.value || 0, lon.value || 0, altitude.value || 0);
    pushCount.value += 1;
    lastPushedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (!autoSync.value) message.success('已推送定位到对讲机');
  } catch (err) {
    if (autoSync.value) autoSync.value = false;
    message.error((err as Error).message);
  }
}

watch([autoSync, intervalSec], () => {
  stopTimer();
  if (autoSync.value && isReady.value && state.protocol === 'K8') {
    void pushOnce();
    timer = setInterval(() => {
      if (!state.busy && isReady.value) void pushOnce();
    }, Math.max(5, intervalSec.value) * 1000);
  }
});

watch(isReady, (ready) => {
  if (!ready && autoSync.value) {
    autoSync.value = false;
    stopTimer();
  }
});

onBeforeUnmount(() => {
  stopTimer();
});
</script>

<template>
  <n-card size="small" class="location-card mb">
    <template #header>
      <div class="loc-header">
        <span>手动位置推送</span>
        <div class="loc-tags">
          <n-tag size="tiny" :bordered="false" class="mono">{{ dmsPreview }}</n-tag>
          <n-tag v-if="lastPushedAt" size="tiny" type="success" :bordered="false">
            已推 {{ pushCount }} 次 · {{ lastPushedAt }}
          </n-tag>
        </div>
      </div>
    </template>

    <div class="loc-grid">
      <div class="loc-field">
        <span class="loc-label">纬度（° ，负值为南纬）</span>
        <n-input-number
          v-model:value="lat"
          size="small"
          :precision="6"
          :step="0.001"
          :min="-90"
          :max="90"
          style="width: 100%"
        />
      </div>
      <div class="loc-field">
        <span class="loc-label">经度（° ，负值为西经）</span>
        <n-input-number
          v-model:value="lon"
          size="small"
          :precision="6"
          :step="0.001"
          :min="-180"
          :max="180"
          style="width: 100%"
        />
      </div>
      <div class="loc-field">
        <span class="loc-label">海拔（m）</span>
        <n-input-number
          v-model:value="altitude"
          size="small"
          :precision="0"
          :step="10"
          :min="0"
          :max="20000"
          style="width: 100%"
        />
      </div>
    </div>

    <div class="loc-actions">
      <n-button size="small" :loading="locating" @click="fetchBrowserLocation">
        获取当前位置
      </n-button>
      <n-button
        type="primary"
        size="small"
        :disabled="!isReady || state.protocol !== 'K8'"
        :loading="state.busy"
        @click="pushOnce"
      >
        推送到对讲机
      </n-button>
      <span class="loc-spacer" />
      <n-select
        v-model:value="intervalSec"
        :options="intervalOptions"
        size="small"
        style="width: 110px"
        :disabled="autoSync"
      />
      <label class="loc-auto">
        <n-switch v-model:value="autoSync" size="small" :disabled="!isReady || state.protocol !== 'K8'" />
        <span>定时推送</span>
      </label>
    </div>
  </n-card>
</template>

<style scoped>
.mb {
  margin-bottom: 14px;
}

.loc-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
}

.loc-tags {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.loc-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px 14px;
  margin-bottom: 12px;
}

.loc-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.loc-label {
  font-size: 12px;
  color: var(--ink-2);
}

.loc-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.loc-spacer {
  flex: 1;
}

.loc-auto {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-2);
  cursor: pointer;
}
</style>
