import { MuseQuotaNote } from './MuseQuotaNote';
import { extractErrorMessage, parseJsonSafe } from '../utils/http';
import { MuseCloudDirectCard } from './MuseCloudDirectCard';
import { GeminiAccountsCard } from './GeminiAccountsCard';
import { StateBackup } from './StateBackup';
import { HubSettings, NotificationSettings } from './DesktopSettings';
import { ThemeSettings } from './ThemeSettings';
import { MessageTrash } from './MessageTrash';
import { isMac, modKey, useLayoutMode } from './desktopBridge';
import {SkillLibrary} from './SkillLibrary';
import {RemoteTunnelCard} from './RemoteTunnelCard';
import {TrustedDevicesCard} from './TrustedDevicesCard';
import { AutomationTriggersCard } from './AutomationTriggersCard';
import {useQuick, saveQuick, ENGINE_ORDER, ENGINE_LABELS, type AssistantEngine} from './quick';
import {useShallow} from 'zustand/react/shallow'
import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  AppWindow,
  Bell,
  Briefcase,
  Check,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  Keyboard,
  Palette,
  Plug,
  RefreshCw,
  RotateCcw,
  Search,
  Sliders,
  Star,
  Terminal,
  Trash2,
  Upload,
  User,
  UserPlus,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { copyToClipboard } from '../clipboard';
import { localizeQuotaNote, t, useI18n } from '../i18n';
import { buildSortedEmployeeRoster } from '../defaultAgent';
import { AgentIcon } from './AgentBadge';
import type { CollaborationMode, PermissionLevel } from '../types';

type SettingsSection =
  | 'skills'
  | 'automations'
  | 'archived'
  | 'general'
  | 'application'
  | 'appearance'
  | 'shortcuts'
  | 'notifications'
  | 'models'
  | 'network'
  | 'profile'
  | `project:${string}`;

function CopyBtn({ text }: { text: string }) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={async () => {
        if (await copyToClipboard(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
      {copied ? tr('Copied', '已复制') : tr('Copy', '复制')}
    </button>
  );
}

const MODE_OPTIONS: { value: CollaborationMode; label: string }[] = [
  { value: 'hierarchy', label: '分层公司' },
  { value: 'orchestrated', label: '单层包工头' },
  { value: 'roundtable', label: '扁平圆桌' },
  { value: 'pipeline', label: '流水线交接' },
  { value: 'manual', label: '手动点将' },
];

const PERM_OPTIONS: { value: PermissionLevel; label: string }[] = [
  { value: 'chat_only', label: '只聊' },
  { value: 'read_only', label: '只读文件' },
  { value: 'write_files', label: '可写文件' },
  { value: 'full', label: '全权限' },
];

const NAV_ITEMS: { id: Exclude<SettingsSection, `project:${string}` | 'profile'>; label: string; sub: string; icon: typeof Sliders }[] = [
  { id: 'general', label: '通用', sub: 'General', icon: Sliders },
  { id: 'application', label: '应用', sub: 'Application', icon: AppWindow },
  { id: 'appearance', label: '外观', sub: 'Appearance', icon: Palette },
  { id:'skills',label:'技能',sub:'Skills',icon:Wrench },
  { id: 'automations', label: '自动化触发', sub: 'Automations Webhooks Schedules', icon: Zap },
  { id: 'shortcuts', label: '快捷键', sub: 'Shortcuts', icon: Keyboard },
  { id: 'notifications', label: '通知', sub: 'Notifications', icon: Bell },
  { id: 'models', label: '模型与 CLI', sub: 'Models', icon: Cpu },
  { id: 'network', label: '环境与连接', sub: 'Environment', icon: Globe },
  { id: 'archived', label: '存档管理', sub: 'Archive 归档 恢复 删除', icon: Archive },
];

function resizeImageToDataUrl(file: File, maxSize = 160): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t('Failed to read image', '读取图片失败')));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error(t('Unsupported image format', '图片格式不支持')));
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const ratio = Math.min(maxSize / img.width, maxSize / img.height, 1);
        const w = Math.max(1, Math.round(img.width * ratio));
        const h = Math.max(1, Math.round(img.height * ratio));
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export function SettingsView() {
  const {
    showSettings,
    health,
    liveUsage,
    rooms,
    activeRoomId,
    agents,
    prefs,
    updatePrefs,
    setShowSettings,
    setShowConnectModal,
    setActiveRoom,
    updateRoom,
    deleteRoom,
    updateAgent,
    refreshLiveUsage,
    refreshHealth,
  } = useWorkspaceStore(useShallow(s=>({showSettings:s.showSettings,health:s.health,liveUsage:s.liveUsage,rooms:s.rooms,activeRoomId:s.activeRoomId,agents:s.agents,prefs:s.prefs,updatePrefs:s.updatePrefs,setShowSettings:s.setShowSettings,setShowConnectModal:s.setShowConnectModal,setActiveRoom:s.setActiveRoom,updateRoom:s.updateRoom,deleteRoom:s.deleteRoom,updateAgent:s.updateAgent,refreshLiveUsage:s.refreshLiveUsage,refreshHealth:s.refreshHealth})));

  const { tr, lang } = useI18n();
  const modeOptions: { value: CollaborationMode; label: string }[] = [
    { value: 'hierarchy', label: tr('Company Hierarchy', '分层公司') },
    { value: 'orchestrated', label: tr('Single Foreman', '单层包工头') },
    { value: 'roundtable', label: tr('Roundtable', '扁平圆桌') },
    { value: 'pipeline', label: tr('Pipeline', '流水线交接') },
    { value: 'manual', label: tr('Manual @Mention', '手动点将') },
  ];
  const permOptions: { value: PermissionLevel; label: string }[] = [
    { value: 'chat_only', label: tr('Chat only', '只聊') },
    { value: 'read_only', label: tr('Read only', '只读文件') },
    { value: 'write_files', label: tr('Write files', '可写文件') },
    { value: 'full', label: tr('Full access', '全权限') },
  ];
  const navItems: { id: Exclude<SettingsSection, `project:${string}` | 'profile'>; label: string; sub: string; icon: typeof Sliders }[] = [
    { id: 'general', label: tr('General', '通用'), sub: 'General 通用 Language 语言', icon: Sliders },
    { id: 'application', label: tr('Application', '应用'), sub: 'Application 应用', icon: AppWindow },
    { id: 'appearance', label: tr('Appearance', '外观'), sub: 'Appearance 外观', icon: Palette },
    { id: 'skills', label: tr('Skills', '技能'), sub: 'Skills 技能', icon: Wrench },
    { id: 'automations', label: tr('Automations', '自动化触发'), sub: 'Automations Webhooks Schedules 自动化 触发器 定时', icon: Zap },
    { id: 'shortcuts', label: tr('Shortcuts', '快捷键'), sub: 'Shortcuts 快捷键', icon: Keyboard },
    { id: 'notifications', label: tr('Notifications', '通知'), sub: 'Notifications 通知', icon: Bell },
    { id: 'models', label: tr('Models & CLI', '模型与 CLI'), sub: 'Models 模型 CLI', icon: Cpu },
    { id: 'network', label: tr('Environment', '环境与连接'), sub: 'Environment Network 环境 连接', icon: Globe },
    { id: 'archived', label: tr('Archive', '存档管理'), sub: 'Archive Trash 存档 归档 恢复 删除 回收站', icon: Archive },
  ];

  const archivedIds = useQuick((s) => s.archived);
  const assistantEngine = useQuick((s) => s.assistantEngine);
  const archivedRooms = rooms.filter((r) => archivedIds.includes(r.id));
  const [confirmPermanentId, setConfirmPermanentId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [section, setSection] = useState<SettingsSection>(() => {
    try {
      const target = sessionStorage.getItem('tynk_settings_section');
      if (target) return target as SettingsSection;
    } catch {
      // ignore
    }
    return 'general';
  });
  const [search, setSearch] = useState('');
  const [triggerRoomId, setTriggerRoomId] = useState('');
  const [shortcutSearch, setShortcutSearch] = useState('');
  const [layoutMode, setLayoutMode] = useLayoutMode();
  const [showToken, setShowToken] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [nameDraft, setNameDraft] = useState(prefs.userName);
  const [subDraft, setSubDraft] = useState(prefs.userSubtitle);
  const [profileSaved, setProfileSaved] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [setupMap, setSetupMap] = useState<
    Record<
      string,
      {
        id: string;
        label: string;
        defaultName: string;
        cliInstalled: boolean;
        viaFallback?: 'antigravity';
        mcpConfigured: boolean;
        mcpMismatch?: boolean;
        configuredUrl?: string | null;
        installCmd: string | null;
        loginCmd: string | null;
      }
    >
  >({});
  const [cliBusy, setCliBusy] = useState<string | null>(null);
  const [cliNotice, setCliNotice] = useState('');
  const [cliError, setCliError] = useState('');
  const [geminiRefreshTick, setGeminiRefreshTick] = useState(0);
  const [importTargetRoomId, setImportTargetRoomId] = useState('');

  const refreshCliSetup = async () => {
    setCliBusy('scan');
    setCliError('');
    setCliNotice('');
    setGeminiRefreshTick((n) => n + 1);
    try {
      const [res] = await Promise.all([
        fetch('/api/setup/status', { cache: 'no-store' }),
        refreshHealth(true),
      ]);
      const data = await parseJsonSafe<{ clients?: Array<Record<string, unknown>>; error?: string }>(res);
      if (res.ok && data) {
        const next: typeof setupMap = {};
        for (const item of (data.clients ?? []) as Array<(typeof setupMap)[string]>) next[item.id] = item;
        setSetupMap(next);
      } else {
        setCliError(
          res.status === 403
            ? tr('CLI detection and MCP setup are only available on the host desktop app.', '本机 CLI 检测与一键配置仅限在运行 Tynk 的本机桌面端使用。')
            : extractErrorMessage(data, tr('Failed to inspect local CLIs', '检测本机 CLI 失败'), res.status),
        );
      }
    } catch (err) {
      setCliError(err instanceof Error ? err.message : tr('Failed to inspect local CLIs', '检测本机 CLI 失败'));
    } finally {
      setCliBusy(null);
    }
  };

  useEffect(() => {
    setCliNotice('');
    setCliError('');
    if (showSettings && section === 'models') {
      void refreshCliSetup();
    }
  }, [showSettings, section]);

  useEffect(() => {
    if (!showSettings) return;
    try { sessionStorage.removeItem('tynk_settings_section'); } catch {}
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) setShowSettings(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showSettings, setShowSettings]);

  useEffect(() => {
    if (section.startsWith('project:')) {
      const pid = section.slice('project:'.length);
      if (!rooms.some((r) => r.id === pid)) {
        setSection('general');
      }
    }
  }, [section, rooms]);

  if (!showSettings) return null;

  const mcpLocalUrl = health.mcpUrl || 'http://127.0.0.1:4321/mcp';

  const uniqueEmployees = buildSortedEmployeeRoster(agents);

  const cliRows = [
    { name: 'ChatGPT / Codex CLI', key: 'codex', defaultName: 'Codex', role: '全栈工程实现与测试', skills: ['代码实现', '单元测试', '脚本自动化'], path: health.installedClis?.codex, autoWake: true },
    { name: 'Claude Code CLI', key: 'claude-code', defaultName: 'Claude', role: '系统架构师与代码审查', skills: ['架构设计', '任务拆解', '复杂重构'], path: health.installedClis?.claude, autoWake: true },
    { name: 'Gemini CLI', key: 'gemini-cli', defaultName: 'Gemini', role: '资料调研与方案验证', skills: ['技术调研', '文档整理', '逻辑核查'], path: health.installedClis?.gemini, autoWake: true },
    { name: tr('Qwen Code CLI', '通义千问 Qwen Code CLI'), key: 'qwen-code', defaultName: 'Qwen', role: '中文全栈开发与重构', skills: ['代码实现', '中文文档', '任务拆解'], path: health.installedClis?.qwen, autoWake: true },
    { name: 'Kimi Code CLI', key: 'kimi-code', defaultName: 'Kimi', role: '长上下文分析与工程协作', skills: ['长文分析', '代码审查', '方案设计'], path: health.installedClis?.kimi, autoWake: true },
    { name: 'Antigravity', key: 'antigravity', defaultName: 'Antigravity', role: '项目统筹与任务调度', skills: ['任务拆解', '进度验收', '全栈交付'], path: health.installedClis?.agy, autoWake: true },
    { name: 'Grok / Grok Bot CLI', key: 'grok', defaultName: 'Grok', role: '实时调研与代码辅助', skills: ['代码辅助', '实时信息'], path: health.installedClis?.grok, autoWake: true },
    { name: 'Cursor', key: 'cursor', defaultName: 'Cursor', role: '前端界面与交互实现', skills: ['React', 'UI组件', '样式打磨'], path: setupMap.cursor?.cliInstalled ? '/Applications/Cursor.app' : null, autoWake: false },
  ];

  const primaryRooms = rooms.filter((r) => !r.thread);
  const effectiveImportRoomId =
    (importTargetRoomId && rooms.some((r) => r.id === importTargetRoomId) ? importTargetRoomId : '') ||
    (activeRoomId && rooms.some((r) => r.id === activeRoomId) ? activeRoomId : '') ||
    primaryRooms[0]?.id ||
    rooms[0]?.id ||
    '';
  const effectiveImportRoom = rooms.find((r) => r.id === effectiveImportRoomId) ?? null;
  const activeRoomAgents = agents.filter((a) => a.roomId === effectiveImportRoomId);

  const runCliTerminal = async (clientId: string, kind: 'install' | 'login') => {
    setCliBusy(`${kind}:${clientId}`);
    setCliError('');
    setCliNotice('');
    try {
      const res = await fetch('/api/setup/terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, kind }),
      });
      const data = await parseJsonSafe<{ error?: string }>(res);
      if (!res.ok) throw new Error(extractErrorMessage(data, tr('Could not open Terminal', '打开终端失败'), res.status));
      setCliNotice(tr('Opened Terminal. Click "Rescan CLIs" once done.', '已在终端启动操作，完成后点「重新检测 CLI」。'));
    } catch (e) {
      setCliError(e instanceof Error ? e.message : tr('Action failed', '操作失败'));
    } finally {
      setCliBusy(null);
    }
  };

  const importSingleCli = async (row: (typeof cliRows)[number]) => {
    const setup = setupMap[row.key];
    setCliBusy(`import:${row.key}`);
    setCliError('');
    setCliNotice('');
    try {
      let didMcp = false;
      if (setup && setup.cliInstalled && !setup.mcpConfigured) {
        const mcpRes = await fetch('/api/setup/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId: setup.id, action: 'install' }),
        });
        const d = await parseJsonSafe<{ error?: string }>(mcpRes);
        if (!mcpRes.ok) {
          throw new Error(extractErrorMessage(d, tr('Failed to write MCP config', '写入 MCP 配置失败'), mcpRes.status));
        }
        didMcp = true;
      }
      const alreadyInRoom = activeRoomAgents.some((a) => a.clientType === row.key && !a.providerId);
      if (effectiveImportRoomId && !alreadyInRoom) {
        const res = await fetch('/api/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: setup?.defaultName || row.defaultName,
            clientType: row.key,
            role: row.role,
            skills: row.skills,
            roomId: effectiveImportRoomId,
            localCli: row.autoWake,
            initialStatus: 'offline',
          }),
        });
        const data = await parseJsonSafe<{ name?: string; error?: string }>(res);
        if (!res.ok) throw new Error(extractErrorMessage(data, tr('Import failed', '导入失败'), res.status));
        setCliNotice(
          tr(
            `Imported ${data?.name || row.defaultName} into "${effectiveImportRoom?.name || 'project'}".`,
            `已一键导入 ${data?.name || row.defaultName} 到项目「${effectiveImportRoom?.name || '当前项目'}」。`,
          ),
        );
      } else if (didMcp) {
        setCliNotice(tr(`Configured MCP for ${row.name}.`, `已完成 ${row.name} MCP 配置。`));
      } else if (!effectiveImportRoomId) {
        throw new Error(tr('Create or select a project first before importing.', '请先创建或选择一个目标项目后再导入。'));
      } else {
        setCliNotice(tr(`${row.name} is already configured and in this project.`, `${row.name} 已完成配置并在当前项目中。`));
      }
      await refreshCliSetup();
    } catch (e) {
      setCliError(e instanceof Error ? e.message : tr('Import failed', '导入失败'));
    } finally {
      setCliBusy(null);
    }
  };

  const readyCliRows = cliRows.filter((row) => {
    const setup = setupMap[row.key];
    const viaAgy = !row.path && (row.key === 'claude-code' || row.key === 'gemini-cli') && Boolean(health.installedClis?.agy);
    return Boolean(row.path) || Boolean(setup?.cliInstalled) || Boolean(setup?.viaFallback) || viaAgy;
  });

  const pendingImportRows = readyCliRows.filter((row) => {
    const setup = setupMap[row.key];
    const needsMcp = Boolean(setup?.cliInstalled && !setup.mcpConfigured);
    const needsJoin = Boolean(
      row.autoWake &&
        effectiveImportRoomId &&
        !activeRoomAgents.some((a) => a.clientType === row.key && !a.providerId),
    );
    return needsMcp || needsJoin;
  });

  const importAllClis = async () => {
    if (!readyCliRows.length) {
      setCliError(tr('No local CLI detected. Install a CLI below or use API / Muse Cloud accounts.', '暂未检测到可用的本机 CLI，请先安装 CLI 或使用上方云端直连。'));
      return;
    }
    if (!pendingImportRows.length) {
      setCliNotice(tr('All ready CLIs are already configured and imported.', '所有本机可用 CLI 均已配置并导入目标项目。'));
      return;
    }
    setCliBusy('all');
    setCliError('');
    setCliNotice('');
    let configured = 0;
    let joined = 0;
    const failures: string[] = [];
    try {
      for (const row of pendingImportRows) {
        const setup = setupMap[row.key];
        if (setup && setup.cliInstalled && !setup.mcpConfigured) {
          try {
            const r = await fetch('/api/setup/mcp', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ clientId: setup.id, action: 'install' }),
            });
            const d = await parseJsonSafe<{ error?: string }>(r);
            if (r.ok) configured++;
            else failures.push(`${row.name} MCP: ${extractErrorMessage(d, tr('failed', '失败'), r.status)}`);
          } catch (err) {
            failures.push(`${row.name} MCP: ${err instanceof Error ? err.message : tr('network error', '网络异常')}`);
          }
        }
        if (
          row.autoWake &&
          effectiveImportRoomId &&
          !activeRoomAgents.some((a) => a.clientType === row.key && !a.providerId)
        ) {
          try {
            const r = await fetch('/api/agents', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: setup?.defaultName || row.defaultName,
                clientType: row.key,
                role: row.role,
                skills: row.skills,
                roomId: effectiveImportRoomId,
                localCli: true,
                initialStatus: 'offline',
              }),
            });
            const d = await parseJsonSafe<{ error?: string }>(r);
            if (r.ok) joined++;
            else failures.push(`${row.name}: ${extractErrorMessage(d, tr('import failed', '导入失败'), r.status)}`);
          } catch (err) {
            failures.push(`${row.name}: ${err instanceof Error ? err.message : tr('network error', '网络异常')}`);
          }
        }
      }
      const parts: string[] = [];
      if (configured) parts.push(tr(`configured ${configured} MCP`, `写入 ${configured} 个 MCP 配置`));
      if (joined) parts.push(tr(`imported ${joined} CLIs into "${effectiveImportRoom?.name || 'project'}"`, `一键导入 ${joined} 个可用 CLI 到「${effectiveImportRoom?.name || '当前项目'}」`));
      await refreshCliSetup();
      if (parts.length > 0) {
        setCliNotice(parts.join(tr(' and ', '，并')) + tr('.', '。'));
      }
      if (failures.length > 0) {
        setCliError(tr('Some items failed: ', '部分导入失败：') + failures.join('；'));
      }
    } finally {
      setCliBusy(null);
    }
  };

  const q = search.trim().toLowerCase();
  const visibleNav = q
    ? navItems.filter((i) => i.label.toLowerCase().includes(q) || i.sub.toLowerCase().includes(q))
    : navItems;
  const visibleProjects = q ? rooms.filter((r) => r.name.toLowerCase().includes(q)) : rooms;

  const selectedProject = section.startsWith('project:')
    ? rooms.find((r) => r.id === section.slice('project:'.length)) ?? null
    : null;

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setAvatarError('');
    try {
      const dataUrl = await resizeImageToDataUrl(file);
      updatePrefs({ userAvatar: dataUrl });
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : tr('Failed to read image', '读取图片失败'));
    }
  };

  const handlePickAvatarClick = async () => {
    setAvatarError('');
    setUploadingAvatar(true);
    try {
      const res = await fetch('/api/system/pick-image', { method: 'POST' });
      const data = await parseJsonSafe<{ ok?: boolean; dataUrl?: string; cancelled?: boolean; unsupported?: boolean; error?: string }>(res);
      if (data?.ok && data.dataUrl) {
        updatePrefs({ userAvatar: data.dataUrl });
        return;
      }
      if (data?.cancelled) return;
      if (data?.unsupported) {
        fileInputRef.current?.click();
        return;
      }
      setAvatarError(extractErrorMessage(data, tr('Upload failed, please try again', '上传失败，请重试'), res.status));
    } catch {
      fileInputRef.current?.click();
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handlePickProjectFolder = async (roomId: string, currentFolders: string[]) => {
    setPickingFolder(true);
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await parseJsonSafe<{ ok?: boolean; path?: string }>(res);
      if (data?.ok && data.path && !currentFolders.includes(data.path)) {
        await updateRoom(roomId, { workspacePaths: [...currentFolders, data.path] });
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const allShortcuts = [
    {
      group: tr('Composer', '对话输入'),
      label: tr('Send message', '发送消息'),
      key: prefs.sendKey === 'shift-enter' ? 'Shift + Enter' : prefs.sendKey === 'cmd-enter' ? `${modKey} + Enter` : 'Enter',
    },
    {
      group: tr('Composer', '对话输入'),
      label: tr('New line', '输入框内换行'),
      key: prefs.sendKey === 'enter' ? 'Control + Enter' : 'Enter',
    },
    { group: tr('Navigation', '窗口与导航'), label: tr('New chat', '新建对话'), key: `${modKey} + N` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Open settings', '打开 / 关闭设置'), key: `${modKey} + ,` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Search projects, members, and messages', '搜索项目、成员和消息'), key: `${modKey} + K` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Toggle sidebar', '收起或展开侧栏'), key: `${modKey} + B` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Chat / Progress / Map / Files / Overview', '对话、进展、地图、资料夹、总控'), key: `${modKey} + 1 – 5` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Activity Center', '通知中心'), key: `${modKey} + J` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Zoom in / out / reset', '放大 / 缩小 / 恢复缩放'), key: `${modKey} + / - / 0` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Reload window', '刷新客户端'), key: `${modKey} + R` },
    { group: tr('Navigation', '窗口与导航'), label: tr('Close modal / Settings', '关闭弹窗 / 设置窗口'), key: 'Esc' },
    {
      group: tr('Navigation', '窗口与导航'),
      label: isMac ? tr('Close window (keep in Dock)', '关闭窗口（回程序坞）') : tr('Close window (or hide to tray)', '关闭窗口（或隐藏到托盘）'),
      key: `${modKey} + W`,
    },
    { group: tr('Mouse', '鼠标交互'), label: tr('Inspect agent token usage & quota', '查看 Agent Token 用量与额度'), key: tr('Right-click agent', '右键 Agent') },
    { group: tr('Mouse', '鼠标交互'), label: tr('Rename / pin / archive project', '项目重命名 / 置顶 / 存档'), key: tr('Right-click project', '右键项目') },
    { group: tr('Mouse', '鼠标交互'), label: tr('Drag member into any project', '将员工拖入新项目'), key: tr('Drag member', '拖拽员工') },
  ];
  const filteredShortcuts = shortcutSearch.trim()
    ? allShortcuts.filter(
        (s) =>
          s.label.toLowerCase().includes(shortcutSearch.trim().toLowerCase()) ||
          s.key.toLowerCase().includes(shortcutSearch.trim().toLowerCase())
      )
    : allShortcuts;

  return (
    <div
      onClick={() => setShowSettings(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-2 backdrop-blur-[2px] md:p-5"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-label={tr('Settings', '设置')}
        className="tynk-settings flex h-[640px] max-h-[88vh] w-[920px] max-w-[94vw] flex-col md:flex-row overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-2xl"
      >
        {/* Left Settings Navigation Rail */}
        <div className="flex shrink-0 items-center gap-3 border-b border-slate-200 p-3 md:hidden">
          <select
            aria-label={tr('Settings section', '设置分类')}
            className="min-w-0 flex-1 rounded-lg border border-slate-200 px-2 py-2 text-sm"
            value={section}
            onChange={e => setSection(e.target.value as SettingsSection)}
          >
            {navItems.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            <option value="profile">{tr('Profile', '个人资料')}</option>
            <optgroup label={tr('Projects', '项目')}>
              {rooms.map(room => <option key={room.id} value={'project:' + room.id}>{room.name}</option>)}
            </optgroup>
          </select>
          <button onClick={() => setShowSettings(false)} className="p-1" aria-label={tr('Close settings', '关闭设置')}><X size={18}/></button>
        </div>
        <nav className="hidden h-full w-56 shrink-0 select-none flex-col border-r border-slate-200/80 bg-[#f8f9fb] md:flex">
          <div className="p-3">
            <div className="flex items-center gap-2 rounded-lg border border-slate-200/90 bg-white px-2.5 py-1.5 text-xs text-slate-500 focus-within:border-blue-400">
              <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={tr('Search settings…', '搜索设置...')}
                className="w-full bg-transparent text-xs text-slate-800 outline-none placeholder:text-slate-400"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-2.5 pb-3">
            <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              {tr('Settings', '设置')}
            </div>
            <div className="space-y-0.5">
              {visibleNav.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => setSection(item.id)}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                      active
                        ? 'bg-slate-200/80 font-medium text-slate-900'
                        : 'text-slate-600 hover:bg-slate-200/50 hover:text-slate-900'
                    }`}
                  >
                    <Icon className={`h-3.5 w-3.5 ${active ? 'text-slate-800' : 'text-slate-400'}`} />
                    <span className="flex-1">{item.label}</span>
                    {item.id === 'archived' && archivedRooms.length > 0 && (
                      <span className="rounded-full bg-slate-200/80 px-1.5 py-0.5 text-[10px] text-slate-600 tabular-nums">
                        {archivedRooms.length}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="mt-4 px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              {tr('Projects', '项目')}
            </div>
            <div className="space-y-0.5">
              {visibleProjects.map((r) => {
                const key: SettingsSection = `project:${r.id}`;
                const active = section === key;
                return (
                  <button
                    key={r.id}
                    onClick={() => setSection(key)}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                      active
                        ? 'bg-slate-200/80 font-medium text-slate-900'
                        : 'text-slate-600 hover:bg-slate-200/50 hover:text-slate-900'
                    }`}
                  >
                    <span className="truncate">{r.name}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Bottom-Left Profile Card */}
          <div className="border-t border-slate-200/80 p-2.5">
            <button
              onClick={() => {
                setNameDraft(prefs.userName);
                setSubDraft(prefs.userSubtitle);
                setSection('profile');
              }}
              className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition ${
                section === 'profile' ? 'bg-white shadow-xs ring-1 ring-slate-200' : 'hover:bg-slate-200/60'
              }`}
            >
              {prefs.userAvatar ? (
                <img
                  src={prefs.userAvatar}
                  alt={prefs.userName}
                  className="h-8 w-8 shrink-0 rounded-full object-cover ring-1 ring-slate-200"
                />
              ) : (
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-600 text-white">
                  <User className="h-4 w-4" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold text-slate-900">{prefs.userName}</div>
                <div className="truncate text-[10px] text-slate-500">{prefs.userSubtitle || tr('Edit profile', '编辑资料')}</div>
              </div>
            </button>
          </div>
        </nav>

        {/* Right Content Pane */}
        <div className="settings-pane relative min-w-0 flex-1 overflow-y-auto bg-white p-4 md:px-8 md:py-7" key={section}>
          <button
            onClick={() => setShowSettings(false)}
            title={tr('Close settings (Esc)', '关闭设置 (Esc)')}
            className="absolute top-5 right-5 hidden md:flex h-7 w-7 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800"
          >
            <X className="h-3.5 w-3.5" />
          </button>

          <div className={`${section === 'skills' || section === 'automations' ? 'max-w-2xl' : 'max-w-xl'} space-y-6`}>
            {section==='skills'&&<><h1 className="mb-4 text-lg font-semibold">{tr('Skills', '技能')}</h1><SkillLibrary/></>}
            {section === 'automations' && (() => {
              const effectiveRoomId = (triggerRoomId && rooms.some((r) => r.id === triggerRoomId))
                ? triggerRoomId
                : (activeRoomId && rooms.some((r) => r.id === activeRoomId))
                  ? activeRoomId
                  : (rooms[0]?.id ?? '');
              return (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h1 className="text-lg font-semibold text-slate-900">{tr('Automations', '自动化触发')}</h1>
                      <p className="mt-1 text-xs text-slate-500">
                        {tr('Configure incoming webhooks and scheduled runs per project.', '按项目配置 Webhook 事件驱动与定时自动执行任务。')}
                      </p>
                    </div>
                    {rooms.length > 0 && (
                      <select
                        aria-label={tr('Select project', '选择项目')}
                        value={effectiveRoomId}
                        onChange={(e) => setTriggerRoomId(e.target.value)}
                        className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-blue-500"
                      >
                        {rooms.map((r) => (
                          <option key={r.id} value={r.id}>{r.name}</option>
                        ))}
                      </select>
                    )}
                  </div>
                  {effectiveRoomId ? (
                    <AutomationTriggersCard key={effectiveRoomId} roomId={effectiveRoomId} />
                  ) : (
                    <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-6 py-10 text-center text-xs text-slate-500">
                      {tr('Create a project first to add automation triggers.', '请先创建一个项目，再配置自动化触发器。')}
                    </div>
                  )}
                </>
              );
            })()}
            {section === 'archived' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('Archive', '存档管理')}</h1>
                <StateBackup/>

                <MessageTrash />

                {archivedRooms.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 px-6 py-10 text-center">
                    <Archive className="mx-auto mb-2 h-6 w-6 text-slate-400" />
                    <div className="text-sm font-medium text-slate-700">{tr('No archived projects', '暂无已存档的项目')}</div>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200/90 bg-white">
                    {archivedRooms.map((r) => {
                      const parent = r.thread?.parentId
                        ? rooms.find((p) => p.id === r.thread?.parentId)
                        : null;
                      const isConfirming = confirmPermanentId === r.id;
                      const isDeleting = deletingId === r.id;
                      return (
                        <div
                          key={r.id}
                          className="flex items-center justify-between gap-3 px-4 py-3"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate text-sm font-medium text-slate-900">
                                {r.name}
                              </span>
                              {r.thread && (
                                <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                                  {parent ? `${parent.name} · ${tr('Branch', '分任务')}` : tr('Branch', '分任务')}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              {tr('Created ', '创建于 ')}{new Date(r.createdAt).toLocaleString()}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {isConfirming ? (
                              <>
                                <button
                                  type="button"
                                  disabled={isDeleting || rooms.length <= 1}
                                  onClick={async () => {
                                    setDeletingId(r.id);
                                    try {
                                      await deleteRoom(r.id);
                                      saveQuick({
                                        archived: archivedIds.filter((id) => id !== r.id),
                                      });
                                      setConfirmPermanentId(null);
                                    } finally {
                                      setDeletingId(null);
                                    }
                                  }}
                                  className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-rose-700 disabled:opacity-50"
                                >
                                  {isDeleting ? tr('Deleting…', '删除中…') : tr('Confirm Delete', '确认彻底删除')}
                                </button>
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => setConfirmPermanentId(null)}
                                  className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
                                >
                                  {tr('Cancel', '取消')}
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const ids = [r.id];
                                    let pid = r.thread?.parentId;
                                    while (pid && !ids.includes(pid)) {
                                      ids.push(pid);
                                      pid = rooms.find((x) => x.id === pid)?.thread?.parentId;
                                    }
                                    saveQuick({
                                      archived: archivedIds.filter((id) => !ids.includes(id)),
                                    });
                                    setActiveRoom(r.id);
                                    setShowSettings(false);
                                  }}
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-50"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  {tr('Restore', '恢复')}
                                </button>
                                <button
                                  type="button"
                                  disabled={rooms.length <= 1}
                                  title={rooms.length <= 1 ? tr('Keep at least one project', '至少保留一个项目') : tr('Delete permanently', '永久删除此项目')}
                                  onClick={() => setConfirmPermanentId(r.id)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50/60 px-2.5 py-1 text-xs font-medium text-rose-600 transition hover:bg-rose-100 disabled:opacity-40"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  {tr('Delete', '彻底删除')}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
            {/* General / 通用 */}
            {section === 'general' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('General', '通用')}</h1>

                {/* Language Switcher */}
                <div className="flex items-center justify-between rounded-xl border border-slate-200/90 px-4 py-3">
                  <div className="text-xs font-medium text-slate-800">
                    {tr('Language', '系统语言')}
                  </div>
                  <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => updatePrefs({ language: 'en' })}
                      className={`rounded-md px-3 py-1 font-medium transition ${
                        lang === 'en' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      English
                    </button>
                    <button
                      type="button"
                      onClick={() => updatePrefs({ language: 'zh' })}
                      className={`rounded-md px-3 py-1 font-medium transition ${
                        lang === 'zh' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      简体中文
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-800">{tr('Layout', '界面布局')}</div>
                  <div className="grid grid-cols-2 gap-3">
                    <button
                      aria-pressed={layoutMode === 'knowledge'}
                      onClick={() => setLayoutMode('knowledge')}
                      className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                        layoutMode === 'knowledge'
                          ? 'border-blue-400 bg-blue-50/50'
                          : 'border-slate-200/90 hover:bg-slate-50'
                      }`}
                    >
                      <Briefcase className="h-4 w-4 shrink-0 text-slate-700" />
                      <span className="text-xs font-semibold text-slate-900">{tr('Knowledge', '知识协作')}</span>
                    </button>
                    <button
                      aria-pressed={layoutMode === 'engineering'}
                      onClick={() => setLayoutMode('engineering')}
                      className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                        layoutMode === 'engineering'
                          ? 'border-blue-400 bg-blue-50/50'
                          : 'border-slate-200/90 hover:bg-slate-50'
                      }`}
                    >
                      <Wrench className="h-4 w-4 shrink-0 text-slate-700" />
                      <span className="text-xs font-semibold text-slate-900">{tr('Engineering', '工程开发')}</span>
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-500">{layoutMode === 'knowledge'
                    ? tr('Narrower reading column, relaxed spacing and timestamps on hover.', '窄栏阅读，宽松行距，悬停显示时间。')
                    : tr('Wide layout for code, tables and technical discussions.', '宽栏显示，适合代码、表格和技术讨论。')}</p>
                </div>

                <div className="flex items-center justify-between rounded-xl border border-slate-200/90 px-4 py-3">
                  <div className="text-xs font-medium text-slate-800">{tr('Send shortcut', '发送快捷键')}</div>
                  <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs">
                    <button
                      onClick={() => updatePrefs({ sendKey: 'enter' })}
                      className={`rounded-md px-2.5 py-1 font-medium transition ${
                        prefs.sendKey === 'enter' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
                      }`}
                    >
                      Enter
                    </button>
                    <button
                      onClick={() => updatePrefs({ sendKey: 'shift-enter' })}
                      className={`rounded-md px-2.5 py-1 font-medium transition ${
                        prefs.sendKey === 'shift-enter' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
                      }`}
                    >
                      Shift+Enter
                    </button>
                    <button
                      onClick={() => updatePrefs({ sendKey: 'cmd-enter' })}
                      className={`rounded-md px-2.5 py-1 font-medium transition ${
                        prefs.sendKey === 'cmd-enter' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
                      }`}
                    >
                      {modKey}+Enter
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-800">
                    {tr('Members', '成员')}
                  </div>
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200/90">
                    {uniqueEmployees.length === 0 ? (
                      <div className="p-4 text-xs text-slate-400">{tr('No members yet', '暂无成员')}</div>
                    ) : (
                      uniqueEmployees.map((emp, idx) => {
                        const isExplicitDefault = prefs.defaultAgentKey === emp.key;
                        const isImplicitDefault = !prefs.defaultAgentKey && idx === 0;
                        const isDefault = isExplicitDefault || isImplicitDefault;
                        return (
                          <div key={emp.key} className="flex items-center justify-between px-4 py-2.5">
                            <div className="flex items-center gap-2.5">
                              <button
                                type="button"
                                title={tr('Default for new chats', '新对话默认成员')}
                                onClick={() =>
                                  updatePrefs({
                                    defaultAgentKey: isExplicitDefault ? undefined : emp.key,
                                  })
                                }
                                className={`rounded p-0.5 transition ${
                                  isDefault
                                    ? 'text-amber-500'
                                    : 'text-slate-300 hover:text-amber-500'
                                }`}
                              >
                                <Star
                                  className={`h-3.5 w-3.5 ${isDefault ? 'fill-amber-400 text-amber-500' : ''}`}
                                />
                              </button>
                              <AgentIcon clientType={emp.clientType} size="sm" />
                              <span className="text-xs font-medium text-slate-800">{emp.name}</span>
                            </div>
                            <select
                              value={emp.sampleAgent.permissionLevel ?? 'full'}
                              onChange={async (e) => {
                                const nextLevel = e.target.value as PermissionLevel;
                                const same = agents.filter(
                                  (a) => a.clientType === emp.clientType && a.name.toLowerCase() === emp.name.toLowerCase()
                                );
                                for (const a of same) {
                                  await updateAgent(a.id, { permissionLevel: nextLevel });
                                }
                              }}
                              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 outline-none focus:border-blue-500"
                            >
                              {permOptions.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </>
            )}

            {/* Application / 应用 */}
            {section === 'application' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('Application', '应用')}</h1>

                <HubSettings />

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-800">{tr('Remote Collaboration', '远程协作')}</div>
                  <div className="flex items-center justify-between rounded-xl border border-slate-200/90 px-4 py-3 text-xs">
                    <div>
                      <div className="font-medium text-slate-800">{tr('Public HTTPS Tunnel', '公网 HTTPS 接入')}</div>
                      <div className="text-[11px] text-slate-500">
                        {tr('Connect mobile Muse or cloud agents securely via access token', '手机 Muse / 云端 Grok 可通过安全密钥远程连入本机项目')}
                      </div>
                    </div>
                    <button
                      onClick={() => setSection('network')}
                      className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                    >
                      {tr('View Token', '查看密钥')}
                    </button>
                  </div>
                </div>

              </>
            )}

            {/* Appearance / 外观 */}
            {section === 'appearance' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('Appearance', '外观')}</h1>
                <ThemeSettings />

                <div className="divide-y divide-slate-100 rounded-xl border border-slate-200/90">
                  <div className="flex items-center justify-between px-4 py-3.5">
                    <div className="text-xs font-medium text-slate-800">{tr('Message bubble color', '气泡颜色')}</div>
                    <div className="flex items-center gap-1.5">
                      {(
                        [
                          { id: 'blue', label: tr('Blue', '清爽蓝'), swatch: 'bg-[#dcebff] ring-blue-300' },
                          { id: 'green', label: tr('Green', '微信绿'), swatch: 'bg-[#d9f7be] ring-emerald-300' },
                          { id: 'slate', label: tr('Slate', '极简灰'), swatch: 'bg-slate-200 ring-slate-300' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          onClick={() => updatePrefs({ bubbleTheme: opt.id })}
                          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
                            prefs.bubbleTheme === opt.id
                              ? 'border-blue-500 bg-blue-50/70 font-medium text-blue-800'
                              : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          <span className={`h-2.5 w-2.5 rounded-full ring-1 ${opt.swatch}`} />
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between px-4 py-3.5">
                    <div className="text-xs font-medium text-slate-800">{tr('Font size', '字体大小')}</div>
                    <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs">
                      {(
                        [
                          { id: 'sm', label: '13px' },
                          { id: 'md', label: '15px' },
                          { id: 'lg', label: '17px' },
                        ] as const
                      ).map((s) => (
                        <button
                          key={s.id}
                          onClick={() => updatePrefs({ fontSize: s.id })}
                          className={`rounded-md px-2.5 py-1 font-medium transition ${
                            prefs.fontSize === s.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
                          }`}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between px-4 py-3.5">
                    <div className="text-xs font-medium text-slate-800">{tr('Chat canvas', '聊天背景')}</div>
                    <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs">
                      <button
                        onClick={() => updatePrefs({ chatBg: 'gray' })}
                        className={`rounded-md px-2.5 py-1 font-medium transition ${
                          prefs.chatBg === 'gray' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
                        }`}
                      >
                        {tr('Soft Gray', '柔和浅灰')}
                      </button>
                      <button
                        onClick={() => updatePrefs({ chatBg: 'white' })}
                        className={`rounded-md px-2.5 py-1 font-medium transition ${
                          prefs.chatBg === 'white' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
                        }`}
                      >
                        {tr('Pure White', '纯白画布')}
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Shortcuts / 快捷键 */}
            {section === 'shortcuts' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('Shortcuts', '快捷键')}</h1>
                <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs">
                  <Search className="h-3.5 w-3.5 text-slate-400" />
                  <input
                    value={shortcutSearch}
                    onChange={(e) => setShortcutSearch(e.target.value)}
                    placeholder={tr('Search shortcuts…', '搜索快捷键...')}
                    className="w-full bg-transparent text-xs text-slate-800 outline-none"
                  />
                </div>
                <div className="divide-y divide-slate-100 rounded-xl border border-slate-200/90 text-xs">
                  {filteredShortcuts.map((s) => (
                    <div key={s.label} className="flex items-center justify-between px-4 py-2.5">
                      <div>
                        <span className="text-slate-800">{s.label}</span>
                        <span className="ml-2 text-[10px] text-slate-400">{s.group}</span>
                      </div>
                      <kbd className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-600">
                        {s.key}
                      </kbd>
                    </div>
                  ))}
                </div>
              </>
            )}

            {/* Notifications / 通知 */}
            {section === 'notifications' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('Notifications', '通知')}</h1>
                <NotificationSettings />
              </>
            )}

            {/* Models & CLI / 模型与 CLI */}
            {section === 'models' && (
              <>
                <div className="flex items-center justify-between">
                  <div>
                    <h1 className="text-lg font-semibold text-slate-900">{tr('Models & CLI', '模型与 CLI')}</h1>
                    <p className="mt-1 text-xs text-slate-500">
                      {tr('Zero-API-key local CLI auto-wake and live quota sync.', '免 API Key 本机 CLI 自动唤醒与官方剩余额度同步。')}
                    </p>
                  </div>
                  <button
                    onClick={() => {
                      setShowSettings(false);
                      setShowConnectModal(true);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
                  >
                    <Plug className="h-3.5 w-3.5" />
                    {tr('Setup MCP / Models', '一键配置 MCP / 国产模型')}
                  </button>
                </div>

                <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200/90 bg-slate-50/70 px-4 py-3 text-xs">
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900">{tr('Default Assistant Engine', '默认系统辅助引擎')}</div>
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      {tr('Used by New Chat, slash commands, and Swarm planning. Prefers non-Codex CLIs by default.', '用于「新建对话」、`/` 快捷命令和「Swarm 拆解」，默认优先使用非 Codex CLI。')}
                    </p>
                  </div>
                  <select
                    aria-label={tr('Default Assistant Engine', '默认系统辅助引擎')}
                    value={assistantEngine}
                    onChange={(e) => saveQuick({ assistantEngine: e.target.value as AssistantEngine })}
                    className="shrink-0 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-blue-500"
                  >
                    <option value="auto">{tr('Auto (prefer non-Codex)', '自动（优先非 Codex）')}</option>
                    {ENGINE_ORDER.map((k) => {
                      const uninstalled = Boolean(health.installedClis && !health.installedClis[k]);
                      return (
                        <option key={k} value={k} disabled={uninstalled && assistantEngine !== k}>
                          {ENGINE_LABELS[k]}
                          {uninstalled ? tr(' (not installed)', '（未安装）') : ''}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <MuseCloudDirectCard />
                <GeminiAccountsCard refreshSignal={geminiRefreshTick} />
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/90 bg-slate-50/70 px-3.5 py-2.5 text-xs">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-slate-600">
                      {tr('Auto-detect installed CLIs and import them into a project in one click.', '自动识别本机已装 CLI，可一键写入 MCP 并拉入指定项目。')}
                    </div>
                    {rooms.length > 0 && (
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
                        <span>{tr('Target project:', '导入到项目：')}</span>
                        <select
                          value={effectiveImportRoomId}
                          onChange={(e) => setImportTargetRoomId(e.target.value)}
                          className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800 outline-none focus:border-blue-500"
                        >
                          {rooms.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.thread ? `↳ ${r.name}` : r.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={cliBusy !== null}
                      onClick={() => void refreshCliSetup()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${cliBusy === 'scan' ? 'animate-spin' : ''}`} />
                      {tr('Rescan CLIs', '重新检测 CLI')}
                    </button>
                    <button
                      type="button"
                      disabled={cliBusy !== null || pendingImportRows.length === 0}
                      onClick={() => void importAllClis()}
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1 text-xs font-medium text-white hover:bg-slate-700 disabled:bg-slate-200 disabled:text-slate-500"
                    >
                      <UserPlus className="h-3 w-3" />
                      {cliBusy === 'all'
                        ? tr('Importing…', '导入中…')
                        : pendingImportRows.length === 0
                          ? readyCliRows.length === 0
                            ? tr('No CLI detected', '未检测到可用 CLI')
                            : tr('All imported', '已全部导入')
                          : tr(`One-click import (${pendingImportRows.length})`, `一键导入可用 CLI (${pendingImportRows.length})`)}
                    </button>
                  </div>
                </div>
                {cliNotice && (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                    {cliNotice}
                  </div>
                )}
                {cliError && (
                  <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                    {cliError}
                  </div>
                )}
                <div className="space-y-2">
                  {cliRows.map((c) => {
                    const quota = liveUsage[c.key];
                    const setup = setupMap[c.key];
                    const viaAgy =
                      !c.path &&
                      (c.key === 'claude-code' || c.key === 'gemini-cli') &&
                      Boolean(health.installedClis?.agy);
                    const isReady = Boolean(c.path) || Boolean(setup?.cliInstalled) || viaAgy;
                    const inRoom = activeRoomAgents.some((a) => a.clientType === c.key && !a.providerId);
                    const needsMcp = Boolean(setup?.cliInstalled && !setup.mcpConfigured);
                    return (
                      <div
                        key={c.name}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/90 px-4 py-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-slate-900">{c.name}</span>
                            {c.path || setup?.cliInstalled ? (
                              <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
                                {tr('Installed', '已安装')}
                              </span>
                            ) : viaAgy ? (
                              <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-700 ring-1 ring-indigo-200">
                                {tr('Ready via Antigravity', '通过 Antigravity 可用')}
                              </span>
                            ) : (
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">
                                {tr('Not installed', '未安装')}
                              </span>
                            )}
                            {setup?.cliInstalled && (
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                  setup.mcpConfigured
                                    ? 'bg-blue-50 text-blue-700'
                                    : setup.mcpMismatch
                                      ? 'bg-rose-50 text-rose-700'
                                      : 'bg-amber-50 text-amber-700'
                                }`}
                              >
                                {setup.mcpConfigured
                                  ? tr('MCP ready', 'MCP 已配置')
                                  : setup.mcpMismatch
                                    ? tr('MCP port mismatch', 'MCP 端口不一致')
                                    : tr('MCP pending', 'MCP 未配置')}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                            {c.path ||
                              (viaAgy
                                ? tr(
                                    `Hosted via local Antigravity (${health.installedClis?.agy})`,
                                    `由本机 Antigravity (${health.installedClis?.agy}) 托管执行；也可单独安装官方 CLI`,
                                  )
                                : tr('CLI not detected locally', '未在本机检测到 CLI'))}
                          </div>
                          {quota?.source === 'muse-cli' ? <MuseQuotaNote quota={quota} /> : quota?.note && (
                            <div className="mt-0.5 text-[11px] text-slate-500">
                              {localizeQuotaNote(quota, lang)}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {setup?.installCmd && !c.path && (
                            <button
                              type="button"
                              disabled={cliBusy !== null}
                              onClick={() => void runCliTerminal(setup.id, 'install')}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              <Terminal className="h-3 w-3" />
                              {viaAgy ? tr('Install CLI', '装独立 CLI') : tr('One-click install', '一键安装')}
                            </button>
                          )}
                          {setup?.loginCmd && c.path && (
                            <button
                              type="button"
                              disabled={cliBusy !== null}
                              onClick={() => void runCliTerminal(setup.id, 'login')}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              <Terminal className="h-3 w-3" />
                              {setup.id === 'antigravity' ? tr('Sign in / Switch', '登录 / 切号') : tr('Sign in', '登录')}
                            </button>
                          )}
                          {isReady && (
                            <button
                              type="button"
                              disabled={cliBusy !== null || (!effectiveImportRoomId && !needsMcp) || (inRoom && !needsMcp)}
                              onClick={() => void importSingleCli(c)}
                              className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:bg-slate-100 disabled:text-slate-500"
                            >
                              <UserPlus className="h-3 w-3" />
                              {needsMcp && !inRoom
                                ? tr('Setup & import', '配置并导入')
                                : needsMcp
                                  ? setup?.mcpMismatch
                                    ? tr('Update MCP', '更新 MCP')
                                    : tr('Configure MCP', '配置 MCP')
                                  : inRoom
                                    ? tr('In project', '已在目标项目')
                                    : tr('Import', '一键导入')}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <button
                  onClick={() => void refreshLiveUsage(true)}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  {tr('Refresh Quotas', '立即刷新官方额度')}
                </button>
              </>
            )}

            {/* Environment / 环境与连接 */}
            {section === 'network' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('Environment & Network', '环境与连接')}</h1>
                <div className="space-y-3 text-xs">
                  <div className="rounded-xl border border-slate-200/90 p-3.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-slate-600">{tr('Local MCP Endpoint', '本机 MCP 地址')}</span>
                      <CopyBtn text={mcpLocalUrl} />
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-slate-800">{mcpLocalUrl}</div>
                  </div>
                  <RemoteTunnelCard />
                  <TrustedDevicesCard />
                  <div className="rounded-xl border border-slate-200/90 p-3.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-slate-600">{tr('Access Token', '公网访问安全密钥')}</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => setShowToken((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
                        >
                          {showToken ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                          {showToken ? tr('Hide', '隐藏') : tr('Show', '显示')}
                        </button>
                        {health.accessToken && <CopyBtn text={health.accessToken} />}
                      </div>
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-slate-800">
                      {showToken ? health.accessToken || tr('(Not set)', '(未设置)') : '••••••••••••••••••••••••••••••••'}
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Profile / 我的资料 */}
            {section === 'profile' && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{tr('Profile', '我的资料')}</h1>

                <div className="rounded-2xl border border-slate-200/90 p-5">
                  <div className="flex items-center gap-4">
                    {prefs.userAvatar ? (
                      <img
                        src={prefs.userAvatar}
                        alt={prefs.userName}
                        className="h-16 w-16 rounded-full object-cover ring-2 ring-slate-200"
                      />
                    ) : (
                      <span className="flex h-16 w-16 items-center justify-center rounded-full bg-blue-600 text-white">
                        <User className="h-8 w-8" />
                      </span>
                    )}
                    <div className="space-y-2">
                      <div className="flex items-center gap-2">
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept="image/*"
                          onChange={(e) => void handleAvatarUpload(e)}
                          className="sr-only"
                        />
                        <button
                          type="button"
                          disabled={uploadingAvatar}
                          onClick={() => void handlePickAvatarClick()}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-60"
                        >
                          <Upload className="h-3.5 w-3.5" />
                          {uploadingAvatar ? tr('Picking…', '选择中...') : tr('Upload Avatar', '上传头像')}
                        </button>
                        {prefs.userAvatar && (
                          <button
                            type="button"
                            onClick={() => updatePrefs({ userAvatar: '' })}
                            className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                          >
                            {tr('Reset', '恢复默认')}
                          </button>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {tr('JPG / PNG / WebP / HEIC, compressed locally', '支持 JPG / PNG / WebP / HEIC，本地自动压缩保存')}
                      </div>
                      {avatarError && (
                        <div className="text-[11px] text-rose-600">{avatarError}</div>
                      )}
                    </div>
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      updatePrefs({ userName: nameDraft, userSubtitle: subDraft.trim() || tr('Workspace Member', '工作台成员') });
                      setProfileSaved(true);
                      setTimeout(() => setProfileSaved(false), 1600);
                    }}
                    className="mt-5 space-y-3 text-xs"
                  >
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">{tr('Display Name', '我的名称')}</span>
                      <input
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        placeholder={tr('Enter your name…', '输入你的名称...')}
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-slate-600">{tr('Subtitle / Email', '副标题 / 邮箱')}</span>
                      <input
                        value={subDraft}
                        onChange={(e) => setSubDraft(e.target.value)}
                        placeholder="e.g. you@example.com"
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
                      />
                    </label>
                    <div className="flex items-center gap-3 pt-1">
                      <button
                        type="submit"
                        className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
                      >
                        {tr('Save Profile', '保存资料')}
                      </button>
                      {profileSaved && <span className="text-[11px] text-emerald-600">✓ {tr('Saved', '已保存')}</span>}
                    </div>
                  </form>
                </div>
              </>
            )}

            {/* Project Settings / 单项目设置 */}
            {selectedProject && (
              <>
                <h1 className="text-lg font-semibold text-slate-900">{selectedProject.name}</h1>

                <div className="space-y-4 text-xs">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="space-y-1 rounded-xl border border-slate-200/90 p-3.5">
                      <span className="text-[11px] font-medium text-slate-600">{tr('Collaboration Mode', '协作模式')}</span>
                      <select
                        value={selectedProject.mode}
                        onChange={(e) =>
                          void updateRoom(selectedProject.id, { mode: e.target.value as CollaborationMode })
                        }
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-800 outline-none"
                      >
                        {modeOptions.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 rounded-xl border border-slate-200/90 p-3.5">
                      <span className="text-[11px] font-medium text-slate-600">{tr('Auto-turn limit (0 = unlimited)', '自动轮次上限（0 为不限）')}</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        key={selectedProject.id}
                        defaultValue={selectedProject.turnLock}
                        onBlur={(e) =>
                          void updateRoom(selectedProject.id, {
                            turnLock: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                          })
                        }
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-800 outline-none"
                      />
                    </label>
                  </div>

                  {(() => {
                    const folders =
                      selectedProject.workspacePaths && selectedProject.workspacePaths.length > 0
                        ? selectedProject.workspacePaths
                        : selectedProject.workspacePath
                          ? [selectedProject.workspacePath]
                          : [];
                    return (
                      <div className="rounded-xl border border-slate-200/90 p-4">
                        <div className="mb-2.5 flex items-center justify-between">
                          <span className="text-xs font-medium text-slate-800">{tr(`Folders (${folders.length})`, `资料夹 (${folders.length})`)}</span>
                          <button
                            type="button"
                            onClick={() => void handlePickProjectFolder(selectedProject.id, folders)}
                            disabled={pickingFolder}
                            className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                          >
                            <FolderOpen className="h-3 w-3" />
                            {pickingFolder ? tr('Picking…', '选择中...') : tr('Add Folder', '添加文件夹')}
                          </button>
                        </div>
                        {folders.length === 0 ? (
                          <div className="rounded-lg border border-dashed border-slate-200 p-4 text-center text-[11px] text-slate-400">
                            {tr('No folders bound yet', '暂未添加文件夹')}
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {folders.map((p) => (
                              <div
                                key={p}
                                className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[11px] text-slate-700"
                              >
                                <span className="truncate">{p}</span>
                                <button
                                  onClick={() =>
                                    void updateRoom(selectedProject.id, {
                                      workspacePaths: folders.filter((x) => x !== p),
                                    })
                                  }
                                  className="shrink-0 text-[10px] text-rose-500 hover:underline"
                                >
                                  {tr('Remove', '移除')}
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  <AutomationTriggersCard key={selectedProject.id} roomId={selectedProject.id} />
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
