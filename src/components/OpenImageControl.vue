<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { NButton, NRadioButton, NRadioGroup, NSlider, NSpace, NTag, useMessage } from 'naive-ui';
import { fromHex, toHex } from '../protocol/bytes';

const props = defineProps<{
  modelValue: unknown;
  disabled?: boolean;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>();

const message = useMessage();
const canvasRef = ref<HTMLCanvasElement | null>(null);
const imgInputRef = ref<HTMLInputElement | null>(null);
const binInputRef = ref<HTMLInputElement | null>(null);

const WIDTH = 128;
const HEIGHT = 64;
const HEADER_LEN = 8;
const BITMAP_LEN = (WIDTH * HEIGHT) / 8; // 1024
const TOTAL_LEN = HEADER_LEN + BITMAP_LEN; // 1032

/** StartLogoFormat.validFlagBytes */
const VALID_FLAG = [0x5a, 0x5a, 0xbc, 0x9a] as const;
const PACKED_HEADER = [0x5a, 0x5a, 0xbc, 0x9a, 0x00, 0x04, 0xff, 0xff] as const;

const layoutMode = ref<'page' | 'row'>('page');
const threshold = ref(128);
const invertImport = ref(false);
const lastImageEl = ref<HTMLImageElement | null>(null);

const bytes = computed<Uint8Array>(() => {
  const out = new Uint8Array(TOTAL_LEN).fill(0xff);
  if (typeof props.modelValue === 'string' && props.modelValue.trim()) {
    try {
      const parsed = fromHex(props.modelValue);
      out.set(parsed.subarray(0, TOTAL_LEN));
    } catch {
      // ignore invalid hex
    }
  }
  return out;
});

const isValidHeader = computed(() => {
  const b = bytes.value;
  return (
    b.length >= HEADER_LEN &&
    b[0] === VALID_FLAG[0] &&
    b[1] === VALID_FLAG[1] &&
    b[2] === VALID_FLAG[2] &&
    b[3] === VALID_FLAG[3]
  );
});

const headerHex = computed(() => toHex(bytes.value.subarray(0, HEADER_LEN), ' '));
const isEmpty = computed(
  () => !isValidHeader.value || bytes.value.subarray(HEADER_LEN).every((b) => b === 0),
);

function getPixel(data: Uint8Array, x: number, y: number): boolean {
  if (!isValidHeader.value) return false;
  const buf = data.subarray(HEADER_LEN);
  if (layoutMode.value === 'page') {
    const page = y >> 3;
    const bit = y & 7;
    const idx = page * WIDTH + x;
    return ((buf[idx] ?? 0) & (1 << bit)) !== 0;
  }
  const idx = y * (WIDTH / 8) + (x >> 3);
  const bit = 7 - (x & 7);
  return ((buf[idx] ?? 0) & (1 << bit)) !== 0;
}

function setPixel(buf: Uint8Array, x: number, y: number, on: boolean) {
  if (layoutMode.value === 'page') {
    const page = y >> 3;
    const bit = y & 7;
    const idx = page * WIDTH + x;
    if (on) buf[idx] |= 1 << bit;
    else buf[idx] &= ~(1 << bit);
  } else {
    const idx = y * (WIDTH / 8) + (x >> 3);
    const bit = 7 - (x & 7);
    if (on) buf[idx] |= 1 << bit;
    else buf[idx] &= ~(1 << bit);
  }
}

function renderCanvas() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const imgData = ctx.createImageData(WIDTH, HEIGHT);
  const d = imgData.data;
  const src = bytes.value;

  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const on = getPixel(src, x, y);
      const p = (y * WIDTH + x) * 4;
      // LCD 风格：bit=1 为暗像素（墨水），bit=0 为亮底
      if (on) {
        d[p] = 15;
        d[p + 1] = 23;
        d[p + 2] = 42;
      } else {
        d[p] = 241;
        d[p + 1] = 245;
        d[p + 2] = 249;
      }
      d[p + 3] = 255;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

onMounted(renderCanvas);
watch([bytes, layoutMode], renderCanvas);

function packPayload(bitmap: Uint8Array): Uint8Array {
  const out = new Uint8Array(TOTAL_LEN);
  out.set(PACKED_HEADER, 0);
  out.set(bitmap.subarray(0, BITMAP_LEN), HEADER_LEN);
  return out;
}

function emitBytes(next: Uint8Array) {
  emit('update:modelValue', toHex(next, ' '));
}

function invertBitmap() {
  const bitmap = isValidHeader.value
    ? bytes.value.subarray(HEADER_LEN).slice()
    : new Uint8Array(BITMAP_LEN);
  for (let i = 0; i < BITMAP_LEN; i++) {
    bitmap[i] = bitmap[i] ^ 0xff;
  }
  emitBytes(packPayload(bitmap));
}

function clearBitmap() {
  // StartLogoFormat.emptyPayload(): 1032 字节全 0xFF
  emitBytes(new Uint8Array(TOTAL_LEN).fill(0xff));
}

function applyImageElement(img: HTMLImageElement) {
  const off = document.createElement('canvas');
  off.width = WIDTH;
  off.height = HEIGHT;
  const ctx = off.getContext('2d');
  if (!ctx) return;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);

  const scale = Math.min(WIDTH / img.width, HEIGHT / img.height);
  const w = Math.round(img.width * scale);
  const h = Math.round(img.height * scale);
  const dx = Math.floor((WIDTH - w) / 2);
  const dy = Math.floor((HEIGHT - h) / 2);
  ctx.drawImage(img, dx, dy, w, h);

  const pixels = ctx.getImageData(0, 0, WIDTH, HEIGHT).data;
  const bitmap = new Uint8Array(BITMAP_LEN);

  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const p = (y * WIDTH + x) * 4;
      const lum = 0.299 * pixels[p] + 0.587 * pixels[p + 1] + 0.114 * pixels[p + 2];
      // start_logo_format.dart: luminance < 128 -> bit = 1
      let on = lum < threshold.value;
      if (invertImport.value) on = !on;
      setPixel(bitmap, x, y, on);
    }
  }
  emitBytes(packPayload(bitmap));
}

watch([threshold, invertImport], () => {
  if (lastImageEl.value && !props.disabled) {
    applyImageElement(lastImageEl.value);
  }
});

function onPickImage(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = '';
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    lastImageEl.value = img;
    applyImageElement(img);
    message.success(`已导入 ${file.name}（128×64）`);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    message.error('图片解码失败');
  };
  img.src = url;
}

async function onPickBin(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = '';
  if (!file) return;
  const buf = new Uint8Array(await file.arrayBuffer());
  const next = new Uint8Array(TOTAL_LEN).fill(0xff);
  if (buf.length === BITMAP_LEN) {
    next.set(PACKED_HEADER, 0);
    next.set(buf, HEADER_LEN);
  } else {
    next.set(buf.subarray(0, TOTAL_LEN));
  }
  lastImageEl.value = null;
  emitBytes(next);
  message.success(`已载入 ${file.name}（${Math.min(buf.length, TOTAL_LEN)} B）`);
}

function downloadBin() {
  const copy = new Uint8Array(bytes.value);
  const blob = new Blob([copy], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'open_image_1032B.bin';
  a.click();
  URL.revokeObjectURL(url);
}
</script>

<template>
  <div class="open-image-box">
    <div class="preview-col">
      <div class="screen-frame">
        <canvas ref="canvasRef" :width="WIDTH" :height="HEIGHT" class="lcd-canvas" />
      </div>
      <div class="screen-meta">
        <n-tag size="tiny" :bordered="false" class="mono">128×64 · 1bpp</n-tag>
        <n-tag v-if="!isValidHeader" size="tiny" type="warning" :bordered="false">未设置 / 无效头</n-tag>
        <n-tag v-else-if="isEmpty" size="tiny" :bordered="false">全空</n-tag>
        <span class="header-hex mono" :title="`前 8 字节头: ${headerHex}`">HDR: {{ headerHex }}</span>
      </div>
    </div>

    <div class="controls-col">
      <div class="ctrl-row">
        <span class="ctrl-label">像素扫描</span>
        <n-radio-group v-model:value="layoutMode" size="small">
          <n-radio-button value="page">页列扫 (Page)</n-radio-button>
          <n-radio-button value="row">行扫描 (Row)</n-radio-button>
        </n-radio-group>
      </div>

      <div v-if="lastImageEl" class="ctrl-row">
        <span class="ctrl-label">二值阈值 ({{ threshold }})</span>
        <n-slider v-model:value="threshold" :min="16" :max="240" :step="4" :disabled="disabled" style="width: 180px" />
      </div>

      <n-space :size="8" wrap>
        <n-button size="small" type="primary" :disabled="disabled" @click="imgInputRef?.click()">
          导入图片 (PNG/JPG)
        </n-button>
        <n-button size="small" :disabled="disabled" @click="binInputRef?.click()">
          导入 .bin
        </n-button>
        <n-button size="small" :disabled="disabled" @click="invertBitmap">反色</n-button>
        <n-button size="small" :disabled="disabled" @click="clearBitmap">清空</n-button>
        <n-button size="small" quaternary :disabled="disabled" @click="downloadBin">导出 .bin</n-button>
      </n-space>

      <input ref="imgInputRef" type="file" accept="image/*" hidden @change="onPickImage" />
      <input ref="binInputRef" type="file" accept=".bin,application/octet-stream" hidden @change="onPickBin" />
    </div>
  </div>
</template>

<style scoped>
.open-image-box {
  grid-column: 1 / -1;
  width: 100%;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 18px;
  align-items: flex-start;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--panel-muted);
}

.preview-col {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  max-width: 100%;
}

.screen-frame {
  align-self: flex-start;
  padding: 8px;
  background: #0b1220;
  border: 2px solid #334155;
  border-radius: 8px;
  display: inline-flex;
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.5);
}

.lcd-canvas {
  width: 256px;
  height: 128px;
  image-rendering: pixelated;
  display: block;
  border-radius: 2px;
}

.screen-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.header-hex {
  font-size: 11px;
  color: var(--ink-3);
}

.controls-col {
  flex: 1 1 240px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 2px;
}

.ctrl-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.ctrl-label {
  font-size: 12px;
  color: var(--ink-2);
  font-weight: 500;
  min-width: 82px;
}
</style>
