import { DesktopCompanion } from './components/DesktopCompanion';
import { useAppearance } from './components/ThemeSettings';
import {SnapshotPage} from './components/QuickPanels';
import {ThreadEditor} from './components/Threads';
import { lazy, Suspense, useEffect, useState } from 'react';
import { QuickSearch } from './components/QuickSearch';
import { Lock } from 'lucide-react';
import { useWorkspaceStore } from './store';
import { useI18n } from './i18n';
import { LeftSidebar } from './components/LeftSidebar';
import { ChatStream } from './components/ChatStream';
import { DraftNewChat } from './components/DraftNewChat';
const EmployeeDetailView = lazy(() =>
  import('./components/EmployeeDetailView').then((m) => ({ default: m.EmployeeDetailView })),
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView })),
);
const ConnectModal = lazy(() =>
  import('./components/ConnectModal').then((m) => ({ default: m.ConnectModal })),
);
const DeviceCompanionView = lazy(() =>
  import('./components/DeviceCompanionView').then((m) => ({ default: m.DeviceCompanionView })),
);

const snapshotId=new URLSearchParams(location.search).get('snapshot')
const isDeviceView=new URLSearchParams(location.search).get('device_view') === '1'
export default function App() {
  const { tr } = useI18n();
  useAppearance();
  const connectSSE = useWorkspaceStore((s) => s.connectSSE);
  const focusedEmployeeKey = useWorkspaceStore((s) => s.focusedEmployeeKey);
  const mobileSidebarOpen = useWorkspaceStore((s) => s.mobileSidebarOpen);
  const setMobileSidebarOpen = useWorkspaceStore((s) => s.setMobileSidebarOpen);

  const roomId = useWorkspaceStore((s) => s.activeRoomId);
  const draftComposer = useWorkspaceStore((s) => s.draftComposer);
  const agentId = useWorkspaceStore((s) => s.selectedAgentId);
  const settings = useWorkspaceStore((s) => s.showSettings);
  const connecting = useWorkspaceStore((s) => s.showConnectModal);
  const [search, setSearch] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('tynk:collapsed') === '1');
  const toggleSidebar = () => setCollapsed((v) => !v);
  useEffect(() => {
    localStorage.setItem('tynk:collapsed', collapsed ? '1' : '0');
  }, [collapsed]);
  const [authState, setAuthState] = useState<'checking' | 'locked' | 'unlocked'>('checking');
  const [tokenInput, setTokenInput] = useState('');
  const [authError, setAuthError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (isDeviceView) return;
    let cancelled = false;
    (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const urlToken = params.get('token')?.trim();
        if (urlToken) {
          const loginRes = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: urlToken }),
          });
          if (loginRes.ok) {
            params.delete('token');
            const cleanUrl =
              window.location.pathname +
              (params.toString() ? `?${params.toString()}` : '') +
              window.location.hash;
            window.history.replaceState({}, '', cleanUrl);
            if (!cancelled) setAuthState('unlocked');
            return;
          }
        }
        const res = await fetch('/api/auth/status');
        if (res.ok) {
          const data = (await res.json()) as { authenticated?: boolean };
          if (!cancelled) setAuthState(data.authenticated ? 'unlocked' : 'locked');
          return;
        }
      } catch {
        // Fallback to unlocked on transient error
      }
      if (!cancelled) setAuthState('unlocked');
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (isDeviceView || snapshotId || authState !== 'unlocked') return;
    return connectSSE();
  }, [authState, connectSSE]);

  useEffect(() => {
    const onView = (event: Event) => {
      const tab = (['chat', 'progress', 'map', 'folder', 'overview'] as const)[
        (event as CustomEvent<number>).detail
      ];
      if (!tab) return;
      const store = useWorkspaceStore.getState();
      if (store.threadEditor || document.querySelector('dialog[open]')) return;
      store.setFocusedEmployee(null);
      if (store.selectedAgentId) store.selectAgent(store.activeRoomId, null);
      store.setCenterTab(tab);
    };
    const runDesktopAction = (action: string) => {
      const store = useWorkspaceStore.getState();
      if (action === 'settings') {
        if (document.querySelector('dialog[open]') || store.threadEditor) return;
        store.setShowSettings(!store.showSettings);
        return;
      }
      if (action === 'new-chat') {
        if (document.querySelector('dialog[open]') || store.threadEditor || store.showSettings || store.showConnectModal) return;
        store.startDraft({ kind: 'chat' });
        return;
      }
      if (action === 'search') {
        if (
          document.querySelector('.quick-dialog[open]') ||
          document.querySelector('.inbox-dialog[open]') ||
          store.threadEditor ||
          store.showConnectModal ||
          store.showSettings
        ) return;
        setSearch((open) => !open);
        return;
      }
      if (action === 'toggle-sidebar') {
        if (window.innerWidth >= 768) setCollapsed((v) => !v);
        return;
      }
      if (action === 'activity') {
        window.dispatchEvent(new Event('tynk-toggle-activity'));
      }
    };
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<{ action?: string }>).detail;
      if (detail?.action) runDesktopAction(detail.action);
    };
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".quick-dialog[open]") || useWorkspaceStore.getState().threadEditor || !(e.metaKey || e.ctrlKey) || e.isComposing || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === ',') {
        e.preventDefault();
        runDesktopAction('settings');
        return;
      }
      if (key === 'n' && !e.shiftKey) {
        e.preventDefault();
        runDesktopAction('new-chat');
        return;
      }
      if (
        key === 'k' && !document.querySelector('.inbox-dialog[open]') &&
        !useWorkspaceStore.getState().showConnectModal &&
        !useWorkspaceStore.getState().showSettings
      ) {
        e.preventDefault();
        setSearch((open) => !open);
      }
      if (key === 'b' && window.innerWidth >= 768) {
        e.preventDefault();
        setCollapsed((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('tynk-view', onView);
    window.addEventListener('tynk-action', onAction);
    return () => {
      window.removeEventListener('tynk-action', onAction);
      window.removeEventListener('tynk-view', onView);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    if (!tokenInput.trim()) return;
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tokenInput.trim() }),
      });
      if (res.ok) {
        setAuthState('unlocked');
        setTokenInput('');
      } else {
        setAuthError('密钥不正确，请核对后重试');
      }
    } catch {
      setAuthError('连接失败，请确认 MacBook 上的 Hub 正在运行');
    } finally {
      setSubmitting(false);
    }
  };

  if (isDeviceView) {
    return (
      <Suspense fallback={null}>
        <DeviceCompanionView />
      </Suspense>
    );
  }

  if (authState === 'checking') {
    return (
      <div className="ios-safe-shell flex h-[100dvh] w-screen items-center justify-center bg-white text-xs text-slate-400">
        {tr('Connecting to Tynk…', '正在连接 Tynk…')}
      </div>
    );
  }

  if (authState === 'locked') {
    return (
      <div className="ios-safe-shell flex h-[100dvh] w-screen items-center justify-center bg-[#f8fafc] p-5">
        <form
          onSubmit={handleUnlock}
          className="w-full max-w-sm space-y-4 rounded-3xl border border-slate-200/90 bg-white p-6 shadow-xl"
        >
          <div className="flex flex-col items-center text-center">
            <img src="/apple-touch-icon.png" alt="Tynk" className="h-14 w-14 rounded-2xl shadow-md" />
            <h1 className="mt-3 text-base font-semibold text-slate-900">Tynk</h1>
            <p className="mt-1 text-xs text-slate-500">
              首次在手机端访问请输入工作台密钥（验证后自动记住 1 年）
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="relative">
              <Lock className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="输入 rt_... 访问密钥"
                autoFocus
                className="w-full rounded-xl border border-slate-300 bg-slate-50 py-2.5 pr-3 pl-9 font-mono text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
              />
            </div>
            {authError && <p className="text-[11px] text-rose-600">{authError}</p>}
          </div>

          <button
            type="submit"
            disabled={!tokenInput.trim() || submitting}
            className="w-full rounded-xl bg-blue-600 py-2.5 text-xs font-semibold text-white shadow-xs transition hover:bg-blue-500 disabled:opacity-40"
          >
            {submitting ? '验证中...' : '解锁进入工作台'}
          </button>
        </form>
      </div>
    );
  }

  if(snapshotId)return <SnapshotPage id={snapshotId}/>
  return (
    <div className="ios-safe-shell tynk-shell flex h-[100dvh] w-screen overflow-hidden bg-[#f2f4f7] text-slate-900">
      {/* Desktop Sidebar */}
      <div className={collapsed && !focusedEmployeeKey ? 'hidden' : 'hidden h-full md:flex'}>
        <LeftSidebar
          onSearch={() => setSearch(true)}
          onCollapse={focusedEmployeeKey ? undefined : toggleSidebar}
        />
      </div>

      {/* Mobile Slide-Over Sidebar Drawer */}
      {mobileSidebarOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div
            className="fixed inset-0 bg-slate-900/35 backdrop-blur-[1px]"
            onClick={() => setMobileSidebarOpen(false)}
          />
          <div className="relative z-10 flex h-full max-w-[85vw] shadow-2xl">
            <LeftSidebar
              onSearch={() => setSearch(true)}
              onCollapse={focusedEmployeeKey ? undefined : toggleSidebar}
            />
          </div>
        </div>
      )}

      <Suspense fallback={<div className="m-auto text-sm text-neutral-500">{tr('Loading…', '正在载入…')}</div>}>
        {focusedEmployeeKey ? (
          <EmployeeDetailView />
        ) : draftComposer ? (
          <DraftNewChat draft={draftComposer} collapsed={collapsed} onExpand={toggleSidebar} />
        ) : (
          <ChatStream
            key={JSON.stringify([roomId, agentId])}
            collapsed={collapsed}
            onExpand={toggleSidebar}
          />
        )}
      </Suspense>
      <Suspense fallback={null}>
        {settings && <SettingsView />}
        {connecting && <ConnectModal />}
      </Suspense>
      <DesktopCompanion />
      <ThreadEditor/>
      {search && <QuickSearch close={() => setSearch(false)} />}
    </div>
  );
}
