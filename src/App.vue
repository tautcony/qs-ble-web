<script setup lang="ts">
import { computed, provide, ref } from 'vue';
import {
  NButton,
  NConfigProvider,
  NDialogProvider,
  NMessageProvider,
  NProgress,
  NTooltip,
  dateZhCN,
  zhCN,
  type GlobalThemeOverrides,
} from 'naive-ui';
import ChannelsView from './views/ChannelsView.vue';
import ConnectView from './views/ConnectView.vue';
import ConsoleView from './views/ConsoleView.vue';
import BackupView from './views/BackupView.vue';
import ListsView from './views/ListsView.vue';
import SettingsView from './views/SettingsView.vue';
import LogPanel from './components/LogPanel.vue';
import { useRadio } from './stores/radio';

export type AppTab = 'connect' | 'channels' | 'settings' | 'lists' | 'backup' | 'console';

const { state, isReady, disconnect } = useRadio();
const tab = ref<AppTab>('connect');
const logOpen = ref(false);

function navigateTo(target: AppTab) {
  tab.value = target;
}

provide('navigateTo', navigateTo);

const themeOverrides: GlobalThemeOverrides = {
  common: {
    primaryColor: '#2563eb',
    primaryColorHover: '#1d4ed8',
    primaryColorPressed: '#1e40af',
    primaryColorSuppl: '#2563eb',
    borderRadius: '8px',
    fontSize: '13px',
  },
  Card: {
    borderColor: '#e2e8f0',
    borderRadius: '10px',
  },
  DataTable: {
    thColor: '#f8fafc',
    thTextColor: '#475569',
    thFontWeight: '600',
    tdColorHover: '#f1f5f9',
  },
};

const statusLabel = computed(() => {
  switch (state.status) {
    case 'idle':
      return '未连接';
    case 'connecting':
      return '连接中…';
    case 'connected':
      return '已连接 · 待握手';
    case 'ready':
      return '已就绪';
    case 'error':
      return '连接异常';
  }
  return state.status;
});

const errorLogCount = computed(() => state.logs.filter((l) => l.dir === 'error').length);

const progressPct = computed(() => {
  if (!state.progress) return 0;
  return Math.round((state.progress.done / Math.max(1, state.progress.total)) * 100);
});

const navItems: { id: AppTab; label: string }[] = [
  { id: 'connect', label: '设备连接' },
  { id: 'channels', label: '信道管理' },
  { id: 'settings', label: '参数设置' },
  { id: 'lists', label: '列表数据' },
  { id: 'backup', label: '备份导出' },
  { id: 'console', label: '调试台' },
];
</script>

<template>
  <n-config-provider :locale="zhCN" :date-locale="dateZhCN" :theme-overrides="themeOverrides">
    <n-message-provider placement="bottom-right">
      <n-dialog-provider>
        <div class="app">
          <header class="topbar">
            <div class="brand">
              <div class="logo" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9" />
                  <path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5" />
                  <circle cx="12" cy="12" r="2" fill="currentColor" />
                  <path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5" />
                  <path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1" />
                </svg>
              </div>
              <div class="brand-text">
                <div class="title">UV-K10 Pro</div>
                <div class="subtitle">Web Bluetooth 写频控制台</div>
              </div>
            </div>

            <nav class="nav" aria-label="主导航">
              <button
                v-for="item in navItems"
                :key="item.id"
                type="button"
                class="nav-item"
                :class="{ active: tab === item.id }"
                @click="tab = item.id"
              >
                <span v-if="item.id === 'connect'" class="nav-dot" :class="state.status" />
                <span>{{ item.label }}</span>
              </button>
            </nav>

            <div class="topbar-right">
              <div class="device-pill" :class="state.status">
                <span class="pill-dot" :class="state.status" />
                <span class="pill-proto">{{ state.protocol }}</span>
                <span class="pill-sep" />
                <span class="pill-name">{{ state.info ? state.info.deviceName : statusLabel }}</span>
                <n-tooltip v-if="state.status !== 'idle'" trigger="hover">
                  <template #trigger>
                    <button type="button" class="pill-disconnect" title="断开连接" @click="disconnect()">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
                        <path d="M18 6L6 18M6 6l12 12" />
                      </svg>
                    </button>
                  </template>
                  断开当前设备
                </n-tooltip>
              </div>

              <n-button
                size="small"
                :type="logOpen ? 'primary' : 'default'"
                :secondary="logOpen"
                class="log-toggle"
                @click="logOpen = !logOpen"
              >
                <template #icon>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M4 6h16M4 12h16M4 18h10" />
                  </svg>
                </template>
                日志
                <span v-if="state.logs.length" class="log-badge" :class="{ err: errorLogCount > 0 }">
                  {{ state.logs.length }}
                </span>
              </n-button>
            </div>
          </header>

          <div class="body" :class="{ 'with-aside': logOpen }">
            <main class="main">
              <div class="main-scroll">
                <ConnectView v-show="tab === 'connect'" />
                <ChannelsView v-show="tab === 'channels'" />
                <SettingsView v-show="tab === 'settings'" />
                <ListsView v-show="tab === 'lists'" />
                <BackupView v-show="tab === 'backup'" />
                <ConsoleView v-show="tab === 'console'" />
              </div>
            </main>

            <aside v-if="logOpen" class="aside">
              <LogPanel @close="logOpen = false" />
            </aside>
          </div>

          <footer class="statusbar">
            <span class="dot" :class="state.status" />
            <span class="status-text">{{ isReady ? '会话就绪' : statusLabel }}</span>
            <span v-if="state.busy" class="busy">
              <span class="busy-sep">·</span>
              <span>{{ state.busyLabel }}</span>
              <n-progress
                v-if="state.progress"
                type="line"
                :percentage="progressPct"
                :height="4"
                :show-indicator="false"
                style="width: 120px; margin-left: 8px"
              />
              <span v-if="state.progress" class="mono pct">{{ progressPct }}%</span>
            </span>
            <span v-if="state.lastError" class="err" :title="state.lastError">{{ state.lastError }}</span>
            <span class="spacer" />
            <span class="mono hint-foot">Web Bluetooth · Chrome / Edge</span>
          </footer>
        </div>
      </n-dialog-provider>
    </n-message-provider>
  </n-config-provider>
</template>

<style scoped>
.app {
  display: grid;
  grid-template-rows: auto 1fr auto;
  height: 100vh;
  background: var(--bg);
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 20px;
  background: var(--panel);
  border-bottom: 1px solid var(--line);
  box-shadow: var(--shadow-sm);
  z-index: 10;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.logo {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  background: linear-gradient(135deg, #2563eb 0%, #0284c7 100%);
  color: #fff;
  display: grid;
  place-items: center;
  box-shadow: 0 2px 6px rgba(37, 99, 235, 0.25);
}

.brand-text .title {
  font-size: 14px;
  font-weight: 700;
  color: var(--ink-1);
  letter-spacing: -0.01em;
  line-height: 1.2;
}

.brand-text .subtitle {
  font-size: 11px;
  color: var(--ink-3);
  margin-top: 1px;
}

.nav {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 10px;
}

.nav-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--ink-2);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, color 0.15s, box-shadow 0.15s;
}

.nav-item:hover {
  color: var(--ink-1);
  background: rgba(255, 255, 255, 0.6);
}

.nav-item.active {
  background: var(--panel);
  color: var(--accent);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}

.nav-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ink-3);
}
.nav-dot.ready {
  background: var(--success);
}
.nav-dot.connecting {
  background: var(--warning);
}
.nav-dot.error {
  background: var(--danger);
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.device-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--panel-muted);
  border: 1px solid var(--line);
  font-size: 12px;
  color: var(--ink-2);
}

.device-pill.ready {
  background: var(--success-soft);
  border-color: #a7f3d0;
  color: #065f46;
}

.device-pill.error {
  background: var(--danger-soft);
  border-color: #fecaca;
  color: #991b1b;
}

.pill-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ink-3);
}
.pill-dot.ready {
  background: var(--success);
  box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.18);
}
.pill-dot.connecting,
.pill-dot.connected {
  background: var(--warning);
}
.pill-dot.error {
  background: var(--danger);
}

.pill-proto {
  font-family: var(--mono);
  font-weight: 600;
  font-size: 11px;
}

.pill-sep {
  width: 1px;
  height: 11px;
  background: currentColor;
  opacity: 0.2;
}

.pill-name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pill-disconnect {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 50%;
  background: rgba(15, 23, 42, 0.08);
  color: inherit;
  cursor: pointer;
  padding: 0;
  transition: background 0.15s;
}
.pill-disconnect:hover {
  background: rgba(15, 23, 42, 0.16);
}

.log-toggle {
  font-weight: 500;
}

.log-badge {
  margin-left: 5px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--hover);
  color: var(--ink-2);
  font-size: 11px;
  font-family: var(--mono);
  line-height: 16px;
}

.log-badge.err {
  background: var(--danger-soft);
  color: var(--danger);
}

.body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-height: 0;
}

.body.with-aside {
  grid-template-columns: minmax(0, 1fr) 400px;
}

.main {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.main-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 22px 28px;
}

.aside {
  min-height: 0;
  border-left: 1px solid var(--line);
}

.statusbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 20px;
  border-top: 1px solid var(--line);
  background: var(--panel);
  font-size: 11px;
  color: var(--ink-3);
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ink-3);
}
.dot.ready {
  background: var(--success);
}
.dot.connected,
.dot.connecting {
  background: var(--warning);
}
.dot.error {
  background: var(--danger);
}

.status-text {
  color: var(--ink-2);
  font-weight: 500;
}

.busy {
  display: flex;
  align-items: center;
  color: var(--ink-2);
}

.busy-sep {
  margin-right: 6px;
  color: var(--ink-3);
}

.pct {
  margin-left: 6px;
  color: var(--ink-3);
}

.err {
  color: var(--danger);
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spacer {
  flex: 1;
}

.hint-foot {
  color: var(--ink-3);
}

@media (max-width: 1100px) {
  .topbar {
    flex-wrap: wrap;
    padding: 10px 14px;
  }
  .nav {
    order: 3;
    width: 100%;
    justify-content: center;
  }
  .body.with-aside {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: 1fr 280px;
  }
  .aside {
    border-left: none;
    border-top: 1px solid var(--line);
  }
}
</style>
