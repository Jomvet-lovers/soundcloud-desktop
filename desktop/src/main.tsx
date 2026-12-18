import { QueryClientProvider } from '@tanstack/react-query';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { applyAccentVars, applyBgVars, applyPerfMode, applyThemeMode } from './lib/apply-theme';
import { initAuthBridge } from './lib/auth-session';
import { setupCacheMaintenance } from './lib/cache';
import { setApiBase, setServerPorts } from './lib/constants';
import { trackedInvoke as invoke, setupUiWatchdog } from './lib/diagnostics';
import { initEdge } from './lib/edge';
import { installFpsCap } from './lib/fps-cap';
import { queryClient } from './lib/query-client';
import { initTooltips } from './lib/tooltip';
import { initTouchInput } from './lib/touch-input';
import './fonts';
import './index.css';
import { THEME_MODES, useSettingsStore } from './stores/settings';

// Native webview context menu (Back/Reload/Inspect/…) is not part of the app UI.
// Keep it off everywhere except text entry, where right-click paste is expected
// (sliders — volume, seek, EQ — are inputs too, but they must not get the menu).
const TEXT_ENTRY_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number']);

document.addEventListener('contextmenu', (e) => {
  const el = e.target as HTMLElement | null;
  const textEntry =
    !!el &&
    (el.isContentEditable ||
      el.tagName === 'TEXTAREA' ||
      (el.tagName === 'INPUT' && TEXT_ENTRY_TYPES.has((el as HTMLInputElement).type)));
  if (textEntry) return;
  e.preventDefault();
});

// 60 fps cap: throttle requestAnimationFrame (see lib/fps-cap.ts). On high-refresh
// displays it drops excess frames (CPU/GPU); at ≤60 Hz it's a no-op. Install it as
// early as possible, before the first rAF cycles.
installFpsCap(60);

// Touch/pen plumbing (html flag, titlebar drag, long-press menu, optional OSK)
// before the first render, so tap targets are correct from the first frame.
initTouchInput();

// Replace WebView-native `title` bubbles with one delegated custom tooltip
// node (lib/tooltip.ts) — zero per-element listeners, no re-renders.
initTooltips();

function scheduleAfterFirstPaint(task: () => void) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if ('requestIdleCallback' in window) {
        window.requestIdleCallback(() => task(), { timeout: 1500 });
      } else {
        setTimeout(task, 1);
      }
    });
  });
}

function startDeferredRuntime() {
  scheduleAfterFirstPaint(() => {
    setupUiWatchdog();
    setupCacheMaintenance();
    void import('./lib/scproxy');
    void import('./lib/tray');
    // lib/audio is statically imported by AppShell/NowPlayingBar, so it is
    // already evaluated with the main bundle — no dynamic import needed here.
    void import('./lib/queue-autopilot').then((m) => m.setupQueueAutopilot());
    void import('./lib/discord');
    void import('./lib/sync-status');
  });
}

async function fixWebviewScale() {
  try {
    const monitorScale = await getCurrentWindow().scaleFactor();
    const webviewDpr = window.devicePixelRatio;
    if (monitorScale > 1 && webviewDpr < monitorScale * 0.8) {
      await getCurrentWebview().setZoom(monitorScale / webviewDpr);
    }
  } catch {}
}

/** Apply the persisted theme before the first React paint, so a light-theme
 *  user never sees a dark flash while ThemeProvider's effects run. */
function applyStoredTheme() {
  const s = useSettingsStore.getState();
  applyPerfMode(s.perfMode);
  applyThemeMode(s.themeMode);
  applyAccentVars(s.accentColor);
  const bg = (THEME_MODES[s.themeMode] ?? THEME_MODES.dark).bg;
  applyBgVars(bg);
  document.documentElement.style.backgroundColor = bg;
}

async function bootstrap() {
  await fixWebviewScale();
  await useSettingsStore.persist.rehydrate();
  applyStoredTheme();

  const [staticPort, proxyPort, apiPort] =
    await invoke<[number, number, number]>('get_server_ports');
  setServerPorts(staticPort, proxyPort);
  setApiBase(apiPort);

  // Transport verdict (direct / relay / workers) before the first request;
  // otherwise a banned user pays a timeout at login.
  await initEdge();

  // Seed the Rust-owned session into the frontend mirror + subscribe to
  // auth:changed before the first render so the shell/login gate is correct.
  await initAuthBridge();

  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <ErrorBoundary fullscreen>
          <App />
        </ErrorBoundary>
      </QueryClientProvider>
    </React.StrictMode>,
  );

  void startDeferredRuntime();
}

/** Last-resort UI when the shell cannot boot. Built with textContent only. */
function renderBootFailure(error: unknown) {
  const root = document.getElementById('root');
  if (!root) return;
  const box = document.createElement('div');
  box.style.cssText =
    'min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;' +
    'gap:10px;padding:24px;background:#08080a;color:rgba(255,255,255,0.72);' +
    'font:13px/1.5 system-ui,sans-serif;text-align:center';
  const title = document.createElement('p');
  title.textContent = 'SoundCloud Desktop could not start';
  title.style.cssText = 'margin:0;font-size:15px;font-weight:600;color:rgba(255,255,255,0.92)';
  const detail = document.createElement('p');
  detail.textContent = error instanceof Error ? error.message : String(error);
  detail.style.cssText =
    'margin:0;max-width:520px;color:rgba(255,255,255,0.5);word-break:break-word';
  const hint = document.createElement('p');
  hint.textContent = 'Details are in desktop.log.';
  hint.style.cssText = 'margin:0;font-size:12px;color:rgba(255,255,255,0.35)';
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload';
  reload.style.cssText =
    'margin-top:6px;height:32px;padding:0 16px;border-radius:8px;cursor:pointer;' +
    'border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.06);' +
    'color:rgba(255,255,255,0.85);font:12px system-ui,sans-serif';
  reload.onclick = () => window.location.reload();
  box.append(title, detail, hint, reload);
  root.replaceChildren(box);
}

void bootstrap().catch((error) => {
  console.error('[Boot] failed:', error);
  renderBootFailure(error);
});
