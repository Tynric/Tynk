import { ConnectionCheck } from './DesktopSettings';
import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Plug,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  UserPlus,
  Wrench,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { copyToClipboard } from '../clipboard';
import { useI18n } from '../i18n';
import { AgentIcon } from './AgentBadge';
import { RemoteTunnelCard, type TunnelStatus } from './RemoteTunnelCard';
import { extractErrorMessage, parseJsonSafe } from '../utils/http';
import type { ClientType } from '../types';

type WizardClient =
  | 'claude-code'
  | 'codex'
  | 'gemini-cli'
  | 'qwen-code'
  | 'kimi-code'
  | 'cursor'
  | 'antigravity'
  | 'muse'
  | 'grok'
  | 'grok-bot';

interface ClientSetupStatus {
  id: 'claude-code' | 'codex' | 'gemini-cli' | 'qwen-code' | 'kimi-code' | 'grok' | 'cursor' | 'antigravity';
  label: string;
  defaultName: string;
  cliInstalled: boolean;
  viaFallback?: 'antigravity';
  cliPath: string | null;
  configPath: string;
  configExists: boolean;
  mcpConfigured: boolean;
  mcpMismatch?: boolean;
  configuredUrl?: string | null;
  installCmd: string | null;
  loginCmd: string | null;
}

interface ProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  needsKey: boolean;
  note: string;
}

interface PublicProvider {
  id: string;
  presetId: string;
  name: string;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  maskedKey: string;
  createdAt: number;
}

const CLIENTS: {
  id: WizardClient;
  label: string;
  defaultName: string;
  defaultRole: string;
  defaultSkills: string;
  badge: string;
}[] = [
  { id: 'claude-code', label: 'Claude Code', defaultName: 'Claude', defaultRole: '系统架构师与代码审查', defaultSkills: '架构设计, 任务拆解, 复杂重构', badge: 'HTTP MCP' },
  { id: 'codex', label: 'Codex CLI', defaultName: 'Codex', defaultRole: '全栈工程实现与测试', defaultSkills: '代码实现, 单元测试, 脚本自动化', badge: 'HTTP / TOML' },
  { id: 'gemini-cli', label: 'Gemini CLI', defaultName: 'Gemini', defaultRole: '资料调研与方案验证', defaultSkills: '技术调研, 文档整理, 逻辑核查', badge: 'HTTP MCP' },
  { id: 'qwen-code', label: '通义千问 Qwen Code', defaultName: 'Qwen', defaultRole: '中文全栈开发与重构', defaultSkills: '代码实现, 中文文档, 任务拆解', badge: 'HTTP MCP' },
  { id: 'kimi-code', label: 'Kimi Code CLI', defaultName: 'Kimi', defaultRole: '长上下文分析与工程协作', defaultSkills: '长文分析, 代码审查, 方案设计', badge: 'HTTP MCP' },
  { id: 'cursor', label: 'Cursor', defaultName: 'Cursor', defaultRole: '前端界面与交互实现', defaultSkills: 'React, UI组件, 样式打磨', badge: 'mcp.json' },
  { id: 'antigravity', label: 'Antigravity', defaultName: 'Antigravity', defaultRole: '项目统筹与任务调度', defaultSkills: '任务拆解, 进度验收, 全栈交付', badge: 'MCP Config' },
  { id: 'muse', label: 'Muse', defaultName: 'Muse', defaultRole: '创意策划与交互设计', defaultSkills: '交互设计, 方案策划, 体验评审', badge: 'HTTP / SSE' },
  { id: 'grok', label: 'Grok', defaultName: 'Grok', defaultRole: '', defaultSkills: '', badge: 'HTTP / SSE' },
  { id: 'grok-bot', label: 'Grok Bot', defaultName: 'Grok Bot', defaultRole: '', defaultSkills: '', badge: 'CLI / MCP' },
];

function CopyButton({ text, label }: { text: string; label?: string }) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (await copyToClipboard(text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 transition hover:bg-slate-50"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
      {copied ? tr('Copied', '已复制') : label ?? tr('Copy', '复制')}
    </button>
  );
}

export function ConnectModal() {
  const { tr } = useI18n();
  const {
    showConnectModal,
    setShowConnectModal,
    health,
    rooms,
    agents,
    activeRoomId: currentRoomId,
    connectRoomId,
  } = useWorkspaceStore();
  const activeRoomId = connectRoomId ?? currentRoomId;
  const activeRoom = rooms.find((r) => r.id === activeRoomId);

  const [tab, setTab] = useState<'setup' | 'domestic' | 'manual'>('setup');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // Tab 1: One-click setup state
  const [setupClients, setSetupClients] = useState<ClientSetupStatus[]>([]);
  const [loadingSetup, setLoadingSetup] = useState(false);
  const [setupError, setSetupError] = useState<'remote' | 'failed' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Tab 2: Domestic / OpenAI-compatible API providers
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [providers, setProviders] = useState<PublicProvider[]>([]);
  const [selectedPreset, setSelectedPreset] = useState('deepseek');
  const [provName, setProvName] = useState('DeepSeek');
  const [provBaseUrl, setProvBaseUrl] = useState('https://api.deepseek.com/v1');
  const [provApiKey, setProvApiKey] = useState('');
  const [provModel, setProvModel] = useState('deepseek-chat');
  const [testingProv, setTestingProv] = useState(false);
  const [testResult, setTestResult] = useState('');
  const [savingProv, setSavingProv] = useState(false);

  // Tab 3: Manual remote config
  const [client, setClient] = useState<WizardClient>('muse');
  const [tunnel, setTunnel] = useState<TunnelStatus | null>(null);
  const preset = CLIENTS.find((c) => c.id === client)!;
  const [agentName, setAgentName] = useState(preset.defaultName);
  const [role, setRole] = useState(preset.defaultRole);
  const [skills, setSkills] = useState(preset.defaultSkills);

  const refreshSetup = async () => {
    setLoadingSetup(true);
    setSetupError(null);
    try {
      const [res, healthRes] = await Promise.all([
        fetch('/api/setup/status', { cache: 'no-store' }),
        fetch('/api/health?fresh=1', { cache: 'no-store' }),
      ]);
      if (!res.ok) {
        setSetupClients([]);
        setSetupError(res.status === 403 ? 'remote' : 'failed');
        return;
      }
      const data = await res.json();
      if (!Array.isArray(data.clients)) throw Error();
      setSetupClients(data.clients);
      if (healthRes.ok) {
        const h = await healthRes.json();
        if (h.installedClis) {
          useWorkspaceStore.setState((s) => ({
            health: { ...s.health, installedClis: h.installedClis },
          }));
        }
      }
    } catch {
      setSetupClients([]);
      setSetupError('failed');
    } finally {
      setLoadingSetup(false);
    }
  };

  const refreshProviders = async () => {
    try {
      const res = await fetch('/api/providers', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.presets)) setPresets(data.presets);
        if (Array.isArray(data.providers)) setProviders(data.providers);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (!showConnectModal) return;
    setNotice('');
    setError('');
    setTestResult('');
    void refreshSetup();
    void refreshProviders();
    const onKey = (e: KeyboardEvent) => {
      if (!e.isComposing && e.key === 'Escape') setShowConnectModal(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showConnectModal, setShowConnectModal]);

  if (!showConnectModal) return null;

  const roomAgents = agents.filter((a) => a.roomId === activeRoomId);

  const applyPreset = (id: string) => {
    setSelectedPreset(id);
    setTestResult('');
    setError('');
    const found = presets.find((p) => p.id === id);
    if (!found) return;
    setProvName(found.id === 'custom' ? '' : found.label.split(' ')[0]);
    setProvBaseUrl(found.baseUrl);
    setProvModel(found.defaultModel);
    if (!found.needsKey) setProvApiKey('');
  };

  const toggleMcpConfig = async (
    clientId: ClientSetupStatus['id'],
    action: 'install' | 'remove',
  ) => {
    setBusyId(`mcp:${clientId}`);
    setError('');
    setNotice('');
    try {
      const res = await fetch('/api/setup/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, action }),
      });
      const data = await parseJsonSafe<{ error?: string }>(res);
      if (!res.ok) throw new Error(extractErrorMessage(data, tr('Failed to update MCP', '写入 MCP 配置失败'), res.status));
      setNotice(
        action === 'install'
          ? tr('MCP saved. Reload your client to apply changes.', 'MCP 配置已写入，请重启外部客户端。')
          : tr('MCP entry removed. Reload the client.', 'MCP 配置已移除，请重启外部客户端。'),
      );
      await refreshSetup();
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('Action failed', '操作失败'));
    } finally {
      setBusyId(null);
    }
  };

  const importAllReady = async () => {
    const mcpTargets = setupClients.filter((c) => c.cliInstalled && !c.mcpConfigured);
    const joinTargets = activeRoomId
      ? setupClients.filter(
          (c) =>
            (c.cliInstalled || Boolean(c.viaFallback)) &&
            c.id !== 'cursor' &&
            !roomAgents.some((a) => a.clientType === c.id && !a.providerId),
        )
      : [];
    if (!mcpTargets.length && !joinTargets.length) {
      setNotice(tr('All ready CLIs are already configured and in this project.', '所有本机可用 CLI 均已配置并加入当前项目。'));
      return;
    }
    setBusyId('all');
    setError('');
    setNotice('');
    const failedMcp: string[] = [];
    const failedJoin: string[] = [];
    let configured = 0;
    let joined = 0;
    try {
      for (const c of mcpTargets) {
        try {
          const res = await fetch('/api/setup/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientId: c.id, action: 'install' }),
          });
          const data = await parseJsonSafe<{ error?: string }>(res);
          if (res.ok) configured++;
          else failedMcp.push(`${c.label} (${extractErrorMessage(data, tr('MCP failed', 'MCP 失败'), res.status)})`);
        } catch (err) {
          failedMcp.push(`${c.label} (${err instanceof Error ? err.message : tr('network error', '网络异常')})`);
        }
      }
      for (const c of joinTargets) {
        const spec = CLIENTS.find((x) => x.id === c.id);
        try {
          const res = await fetch('/api/agents', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: c.defaultName,
              clientType: c.id,
              role: spec?.defaultRole ?? '',
              skills: spec?.defaultSkills.split(/[,，、]/).map((s) => s.trim()).filter(Boolean) ?? [],
              roomId: activeRoomId,
              localCli: true,
              initialStatus: 'offline',
            }),
          });
          const data = await parseJsonSafe<{ error?: string }>(res);
          if (res.ok) joined++;
          else failedJoin.push(`${c.label} (${extractErrorMessage(data, tr('join failed', '加入失败'), res.status)})`);
        } catch (err) {
          failedJoin.push(`${c.label} (${err instanceof Error ? err.message : tr('network error', '网络异常')})`);
        }
      }
      const parts: string[] = [];
      if (configured) parts.push(tr(`configured ${configured} MCP`, `写入 ${configured} 个 MCP 配置`));
      if (joined) parts.push(tr(`added ${joined} members to current project`, `一键拉入 ${joined} 位可用 CLI 成员`));
      if (parts.length) {
        setNotice(parts.join(tr(' and ', '，并')) + tr('.', '。'));
      }
      const failed = [...failedMcp, ...failedJoin];
      if (failed.length) setError(tr('Failed: ', '部分操作失败：') + failed.join('；'));
      await refreshSetup();
    } finally {
      setBusyId(null);
    }
  };

  const openTerminal = async (
    clientId: ClientSetupStatus['id'],
    kind: 'install' | 'login',
  ) => {
    setBusyId(`term:${clientId}`);
    setError('');
    try {
      const res = await fetch('/api/setup/terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, kind }),
      });
      const data = await parseJsonSafe<{ error?: string }>(res);
      if (!res.ok) throw new Error(extractErrorMessage(data, tr('Could not open Terminal', '打开终端失败'), res.status));
      setNotice(tr('Finish in Terminal, then choose Rescan.', '请在终端完成操作，再点「重新检测」。'));
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('Could not open Terminal', '打开终端失败'));
    } finally {
      setBusyId(null);
    }
  };

  const joinClientToRoom = async (c: ClientSetupStatus) => {
    if (!activeRoomId) {
      setError(tr('Please create or select a project first.', '请先创建或选择一个项目。'));
      return;
    }
    setBusyId(`join:${c.id}`);
    setError('');
    setNotice('');
    try {
      const spec = CLIENTS.find((x) => x.id === c.id);
      const res = await fetch('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: c.defaultName,
          clientType: c.id,
          role: spec?.defaultRole ?? '',
          skills: spec?.defaultSkills.split(/[,，、]/).map((s) => s.trim()).filter(Boolean) ?? [],
          roomId: activeRoomId,
          localCli: c.id !== 'cursor',
          initialStatus: 'offline',
        }),
      });
      const data = await parseJsonSafe<{ name?: string; error?: string }>(res);
      if (!res.ok) throw new Error(extractErrorMessage(data, tr('Could not join', '加入失败'), res.status));
      setNotice(c.id === 'cursor'
        ? tr('Member added. Use the startup prompt in Cursor to connect.', '成员已加入。请在 Cursor 里使用入座口令连接。')
        : tr(`Member added. Send @${data?.name || c.defaultName} a message to verify a reply.`, `成员已加入。发送 @${data?.name || c.defaultName} 消息验证回复。`));
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('Could not join', '加入失败'));
    } finally {
      setBusyId(null);
    }
  };

  const handleTestProvider = async () => {
    setTestingProv(true);
    setTestResult('');
    setError('');
    try {
      const res = await fetch('/api/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: provBaseUrl,
          apiKey: provApiKey,
          model: provModel,
        }),
      });
      const data = await parseJsonSafe<{ latencyMs?: number; error?: string }>(res);
      if (!res.ok) throw new Error(extractErrorMessage(data, tr('Test failed', '测试失败'), res.status));
      setTestResult(tr(`Connected · ${data?.latencyMs ?? 0} ms`, `连通成功 · ${data?.latencyMs ?? 0} 毫秒`));
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('Connection failed', '连通测试失败'));
    } finally {
      setTestingProv(false);
    }
  };

  const joinProviderToRoom = async (prov: PublicProvider) => {
    if (!activeRoomId) {
      throw new Error(tr('Please create or select a project first.', '请先创建或选择一个项目。'));
    }
    const res = await fetch('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: prov.name,
        clientType: 'api-model' as ClientType,
        role: `${prov.model}`,
        skills: ['对话', '分析', '写作', '代码'],
        providerId: prov.id,
        preferredModel: prov.model,
        roomId: activeRoomId,
        initialStatus: 'offline',
      }),
    });
    const data = await parseJsonSafe<{ name?: string; error?: string }>(res);
    if (!res.ok) throw new Error(extractErrorMessage(data, tr('Could not join the project', '加入项目失败'), res.status));
    setNotice(tr(`Added ${data?.name || prov.name} · ${prov.model}`, `已加入 ${data?.name || prov.name} · ${prov.model}`));
  };

  const handleSaveAndJoinProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingProv) return;
    setSavingProv(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch('/api/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presetId: selectedPreset,
          name: provName,
          baseUrl: provBaseUrl,
          apiKey: provApiKey,
          model: provModel,
        }),
      });
      const data = await parseJsonSafe<{ provider?: PublicProvider; error?: string }>(res);
      if (!res.ok) throw new Error(extractErrorMessage(data, tr('Could not save', '保存失败'), res.status));
      await refreshProviders();
      if (activeRoomId && data?.provider) await joinProviderToRoom(data.provider);
      setProvApiKey('');
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Could not save', '保存失败'));
    } finally {
      setSavingProv(false);
    }
  };

  const handleDeleteProvider = async (id: string) => {
    if (!window.confirm(tr('Remove this model configuration?', '移除此模型配置？'))) return;
    setError('');
    setNotice('');
    const res = await fetch(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
    if (res?.ok) {
      await refreshProviders();
      setNotice(tr('Configuration removed', '已移除该模型配置。'));
    } else setError(tr('Could not remove the configuration.', '未能移除此配置。'));
  };

  // Manual config helper
  const mcpUrl = health.mcpUrl || 'http://127.0.0.1:4321/mcp';
  // Keep the full access token out of example snippets and copied setup notes.
  const remoteEndpoint = tunnel?.mcpUrl?.split('?')[0] ?? 'https://<host>/mcp';
  const stdioJs = health.workspaceRoot
    ? `${health.workspaceRoot}/server/dist/stdio-bridge.js`
    : '<root>/server/dist/stdio-bridge.js';
  const currentPreset = presets.find((p) => p.id === selectedPreset);

  const getConfigSnippet = (id: WizardClient): { title: string; code: string; note: string } => {
    switch (id) {
      case 'muse':
        return {
          title: tr('Muse setup', 'Muse 配置'),
          code: `# HTTPS\n${remoteEndpoint}\nAuthorization: Bearer <token>\n\n# Local\n${mcpUrl}\n\n# Stdio JSON\n${JSON.stringify({ mcpServers: { 'roundtable-hub': { command: 'node', args: [stdioJs] } } }, null, 2)}`,
          note: tr('For HTTPS, use the access token from Settings → Environment. Local access needs no token.', '远程访问请使用「设置 → 环境与连接」中的密钥。本机访问免密钥。'),
        };
      case 'grok':
      case 'grok-bot':
        return {
          title: tr('Grok / Grok Bot setup', 'Grok / Grok Bot 配置'),
          code: `grok mcp add --transport http roundtable-hub ${mcpUrl}`,
          note: tr('Paste the startup prompt to join this project.', '接入后发送下方口令即可入座当前项目。'),
        };
      case 'claude-code':
        return {
          title: tr('Claude Code in Terminal', 'Claude Code 终端接入'),
          code: `claude mcp add --transport http roundtable-hub ${mcpUrl}`,
          note: tr('You can also use 1-Click MCP Setup.', '也可在第一页直接点「一键接入 MCP」。'),
        };
      case 'codex':
        return {
          title: '~/.codex/config.toml',
          code: `[mcp_servers."roundtable-hub"]\nurl = "${mcpUrl}"`,
          note: tr('You can also use 1-Click MCP Setup.', '也可在第一页直接点「一键接入 MCP」。'),
        };
      case 'gemini-cli':
        return {
          title: '~/.gemini/settings.json',
          code: JSON.stringify({ mcpServers: { 'roundtable-hub': { httpUrl: mcpUrl } } }, null, 2),
          note: tr('You can also use 1-Click MCP Setup.', '也可在第一页直接点「一键接入 MCP」。'),
        };
      case 'qwen-code':
        return {
          title: '~/.qwen/settings.json',
          code: JSON.stringify({ mcpServers: { 'roundtable-hub': { httpUrl: mcpUrl } } }, null, 2),
          note: tr('You can also configure MCP or install from the first tab.', '也可在第一页直接点「一键接入 MCP」或「终端安装」。'),
        };
      case 'kimi-code':
        return {
          title: '~/.kimi-code/mcp.json',
          code: JSON.stringify({ mcpServers: { 'roundtable-hub': { url: mcpUrl } } }, null, 2),
          note: tr('You can also configure MCP or install from the first tab.', '也可在第一页直接点「一键接入 MCP」或「终端安装」。'),
        };
      case 'cursor':
        return {
          title: '~/.cursor/mcp.json',
          code: JSON.stringify({ mcpServers: { 'roundtable-hub': { url: mcpUrl } } }, null, 2),
          note: tr('You can also use 1-Click MCP Setup.', '也可在第一页直接点「一键接入 MCP」。'),
        };
      case 'antigravity':
        return {
          title: '~/.gemini/antigravity/mcp_config.json',
          code: JSON.stringify({ mcpServers: { 'roundtable-hub': { serverUrl: mcpUrl } } }, null, 2),
          note: tr('You can also use 1-Click MCP Setup.', '也可在第一页直接点「一键接入 MCP」。'),
        };
    }
  };
  const snippet = getConfigSnippet(client);
  const register = JSON.stringify({
    name: agentName, clientType: client, role, roomId: activeRoomId,
    skills: skills.split(/[,，、]/).map(s => s.trim()).filter(Boolean),
  });
  const startupPrompt = tr(
    `Use roundtable-hub MCP to call register_agent with ${register}. Then wait for @mentions with wait_for_messages.`,
    `请通过 roundtable-hub MCP 调用 register_agent 报到，参数为 ${register}。之后调用 wait_for_messages 等待 @点名。`,
  );

  return (
    <div
      onClick={() => setShowConnectModal(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-[2px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-label={tr('Connect agents', '接入成员')}
        className="tynk-connect flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200/80 px-5 py-3.5">
          <div>
            <h2 className="text-[15px] font-semibold text-slate-900">
              {tr('Connect Agents & Models', '接入成员与模型配置')}
            </h2>
            <p className="mt-0.5 text-[11px] text-slate-500">
              {tr(
                `Target project: ${activeRoom?.name ?? 'None'} · 1-click local MCP setup or OpenAI-compatible API models`,
                `目标项目：${activeRoom?.name ?? '未选择'} · 一键配置本机 MCP 或直接导入国产 API 模型`,
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowConnectModal(false)}
            aria-label={tr('Close setup', '关闭配置')}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 3 Mode Tabs */}
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-200/80 bg-[#f8f9fb] px-3 py-2 text-xs whitespace-nowrap md:px-5">
          <button
            type="button"
            onClick={() => {
              setTab('setup');
              setError('');
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'setup'
                ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200'
                : 'text-slate-600 hover:bg-slate-200/60'
            }`}
          >
            <Plug className="h-3.5 w-3.5" />
            {tr('1-Click MCP Setup', '一键体检与 MCP')}
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('domestic');
              setError('');
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'domestic'
                ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200'
                : 'text-slate-600 hover:bg-slate-200/60'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            {tr('API / Domestic Models', '国产 / API 模型')}
            {providers.length > 0 && (
              <span className="rounded-full bg-sky-100 px-1.5 text-[10px] text-sky-700">
                {providers.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('manual');
              setError('');
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'manual'
                ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200'
                : 'text-slate-600 hover:bg-slate-200/60'
            }`}
          >
            <Wrench className="h-3.5 w-3.5" />
            {tr('Manual / Remote', '手动 / 远程配置')}
          </button>
        </div>

        {/* Notices */}
        {(notice || error) && (
          <div className="px-5 pt-3">
            {notice && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                {notice}
              </div>
            )}
            {error && (
              <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {error}
              </div>
            )}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {tab === 'setup' && (
            <div className="space-y-3">
              <ConnectionCheck room={activeRoom} members={roomAgents} key={activeRoomId} />
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/90 bg-slate-50/70 px-3.5 py-2.5 text-xs">
                <div className="text-slate-600">
                  {tr('Existing MCP files are backed up before changes.', '修改前自动备份已有 MCP 配置文件。')}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={loadingSetup}
                    onClick={() => void refreshSetup()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingSetup ? 'animate-spin' : ''}`} />
                    {tr('Rescan', '重新检测')}
                  </button>
                  <button
                    type="button"
                    disabled={
                      busyId !== null ||
                      loadingSetup ||
                      (!setupClients.some((c) => c.cliInstalled && !c.mcpConfigured) &&
                        !setupClients.some(
                          (c) =>
                            (c.cliInstalled || Boolean(c.viaFallback)) &&
                            c.id !== 'cursor' &&
                            !roomAgents.some((a) => a.clientType === c.id),
                        ))
                    }
                    onClick={() => void importAllReady()}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-50"
                  >
                    <Plug className="h-3 w-3" />
                    {busyId === 'all'
                      ? tr('Importing…', '正在一键导入…')
                      : tr('One-click import all ready CLIs', '一键配置并导入全部可用 CLI')}
                  </button>
                </div>
              </div>

              {/* Installed / Ready Clients (Ready to configure & join) */}
              {(() => {
                if (setupError) return <p role="alert" className="text-xs text-amber-700">{setupError === 'remote'
                  ? tr('Open Tynk on the host computer to manage local clients.', '请在运行 Hub 的宿主机上管理本地客户端。')
                  : tr('Local scan failed. Check the Hub, then rescan.', '本机检测失败，请检查 Hub 后重新检测。')}</p>;
                if (loadingSetup && !setupClients.length) return <p className="text-xs text-slate-500">{tr('Scanning…', '正在检测…')}</p>;
                const installedList = setupClients.filter((c) => c.cliInstalled || Boolean(c.viaFallback));
                const notInstalledList = setupClients.filter((c) => !c.cliInstalled && !c.viaFallback);
                return (
                  <>
                    <div className="space-y-1.5">
                      <div className="px-0.5 text-[11px] font-medium text-slate-500">
                        {tr('Ready locally', '本机可用')} ({installedList.length})
                      </div>
                      {installedList.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-4 py-5 text-center text-xs text-slate-500">
                          {tr('No CLI found. Install one below or switch to API models.', '暂未检测到已安装的本地 CLI，可在下方安装或切到「国产 / API 模型」直连。')}
                        </div>
                      ) : (
                        <div className="divide-y divide-slate-100 rounded-xl border border-slate-200/90 bg-white">
                          {installedList.map((c) => {
                            const seat = roomAgents.find((a) => a.clientType === c.id && !a.providerId);
                            const alreadyInRoom = Boolean(seat);
                            const viaAgy = !c.cliInstalled && c.viaFallback === 'antigravity';
                            return (
                              <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <AgentIcon clientType={c.id} size="sm" />
                                  <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="font-semibold text-slate-900">{c.label}</span>
                                      {viaAgy ? (
                                        <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
                                          {tr('Ready via Antigravity', '通过 Antigravity 可用')}
                                        </span>
                                      ) : (
                                        <>
                                          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                                            {tr('Installed', '已安装')}
                                          </span>
                                          <span
                                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                              c.mcpConfigured
                                                ? 'bg-blue-50 text-blue-700'
                                                : c.mcpMismatch
                                                  ? 'bg-rose-50 text-rose-700'
                                                  : 'bg-amber-50 text-amber-700'
                                            }`}
                                          >
                                            {c.mcpConfigured
                                              ? tr('MCP configured', 'MCP 已配置')
                                              : c.mcpMismatch
                                                ? tr('MCP port mismatch', 'MCP 端口不一致')
                                                : tr('No MCP config', 'MCP 未配置')}
                                          </span>
                                        </>
                                      )}
                                    </div>
                                    <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                                      {viaAgy
                                        ? tr('Powered by local Antigravity CLI (standalone CLI optional)', '由本机 Antigravity CLI 托管执行（也可按需安装独立 CLI）')
                                        : c.configPath}
                                    </div>
                                    {seat && <p className={seat.cliIssue ? 'text-[11px] text-amber-700' : 'text-[11px] text-slate-500'}>
                                      {seat.muted ? tr('Muted', '已静音')
                                        : seat.cliIssue === 'login' ? tr('Sign in again, then retry.', '请重新登录后重试。')
                                        : seat.cliIssue === 'failed' ? tr('Last run failed. Check Activity.', '上次执行失败，请查看通知中心。')
                                        : seat.status === 'waiting' ? tr('Listening', '监听中')
                                        : seat.status === 'working' ? tr('Working', '执行中')
                                        : seat.messageCount > 0 ? tr('Previously replied', '已有回复记录')
                                        : tr('Awaiting first reply', '尚未验证回复')}
                                    </p>}
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-1.5">
                                  {viaAgy && c.installCmd ? (
                                    <button
                                      type="button"
                                      disabled={busyId !== null}
                                      onClick={() => void openTerminal(c.id, 'install')}
                                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                                    >
                                      <Terminal className="h-3 w-3" />
                                      {tr('Install standalone', '装独立 CLI')}
                                    </button>
                                  ) : (
                                    <>
                                      {c.loginCmd && (
                                        <button
                                          type="button"
                                          disabled={busyId !== null}
                                          onClick={() => void openTerminal(c.id, 'login')}
                                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                                        >
                                          <Terminal className="h-3 w-3" />
                                          {c.id === 'antigravity' ? tr('Sign in / Switch', '登录 / 切号') : tr('Sign in', '登录')}
                                        </button>
                                      )}
                                      {c.mcpConfigured ? (
                                        <button
                                          type="button"
                                          disabled={busyId !== null}
                                          onClick={() => void toggleMcpConfig(c.id, 'remove')}
                                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-500 hover:border-rose-200 hover:text-rose-600"
                                        >
                                          {tr('Remove MCP', '移除 MCP')}
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={busyId !== null}
                                          onClick={() => void toggleMcpConfig(c.id, 'install')}
                                          className="rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                                        >
                                          {busyId === `mcp:${c.id}` ? tr('Writing…', '写入中…') : tr('Configure MCP', '配置 MCP')}
                                        </button>
                                      )}
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    disabled={busyId !== null || alreadyInRoom || !activeRoomId}
                                    title={!activeRoomId ? tr('Select a project first', '请先选择项目') : undefined}
                                    onClick={() => void joinClientToRoom(c)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-45"
                                  >
                                    <UserPlus className="h-3 w-3" />
                                    {alreadyInRoom ? tr('Joined', '已在房间') : tr('Add member', '拉入房间')}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Not Installed Clients (Only show install or cleanup — never nag to configure MCP!) */}
                    {notInstalledList.length > 0 && (
                      <details className="rounded-xl border border-slate-200/80 bg-slate-50/50">
                        <summary className="cursor-pointer px-4 py-2.5 text-[11px] font-medium text-slate-500 select-none hover:text-slate-800">
                          {tr('Other clients', '其他未安装客户端')} ({notInstalledList.length})
                        </summary>
                        <div className="divide-y divide-slate-100 border-t border-slate-200/70 bg-white">
                          {notInstalledList.map((c) => (
                            <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
                              <div className="flex min-w-0 items-center gap-2.5">
                                <AgentIcon clientType={c.id} size="sm" />
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="font-medium text-slate-700">{c.label}</span>
                                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] text-slate-400">
                                      {tr('Not installed', '未安装')}
                                    </span>
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5">
                                {c.mcpConfigured && (
                                  <button
                                    type="button"
                                    disabled={busyId !== null}
                                    onClick={() => void toggleMcpConfig(c.id, 'remove')}
                                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-500 hover:border-rose-200 hover:text-rose-600"
                                  >
                                    {tr('Remove leftover MCP entry', '清理残留 MCP')}
                                  </button>
                                )}
                                {c.installCmd ? (
                                  <button
                                    type="button"
                                    disabled={busyId !== null}
                                    onClick={() => void openTerminal(c.id, 'install')}
                                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
                                  >
                                    <Terminal className="h-3 w-3" />
                                    {tr('Install in Terminal', '终端安装')}
                                  </button>
                                ) : (
                                  <span className="text-[11px] text-slate-400">{tr('Install the desktop app first', '需先安装桌面客户端')}</span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </>
                );
              })()}
            </div>
          )}

          {tab === 'domestic' && (
            <div className="space-y-4">
              {/* Presets */}
              <div>
                <div className="mb-2 text-xs font-medium text-slate-600">{tr('Choose an OpenAI-compatible provider', '选择国产 / OpenAI 兼容模型厂商')}</div>
                <div className="flex flex-wrap gap-1.5">
                  {presets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => applyPreset(p.id)}
                      className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                        selectedPreset === p.id
                          ? 'bg-slate-900 text-white'
                          : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                {currentPreset?.note && (
                  <p className="mt-1.5 text-[11px] text-slate-500">{currentPreset.note}</p>
                )}
              </div>

              {/* Add Provider Form */}
              <form
                onSubmit={(e) => void handleSaveAndJoinProvider(e)}
                className="space-y-3 rounded-xl border border-slate-200/90 bg-slate-50/70 p-4 text-xs"
              >
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="grid gap-1">
                    <span className="font-medium text-slate-700">{tr('Member name', '成员名称')}</span>
                    <input
                      required
                      value={provName}
                      onChange={(e) => setProvName(e.target.value)}
                      placeholder={tr('DeepSeek / Kimi / Qwen', '例如 DeepSeek / Kimi / 千问')}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs outline-none focus:border-blue-500"
                    />
                  </label>
                  <label className="grid gap-1">
                    <span className="font-medium text-slate-700">{tr('Model ID', '模型 ID')}</span>
                    <input
                      required
                      value={provModel}
                      onChange={(e) => setProvModel(e.target.value)}
                      placeholder={tr('deepseek-chat / glm-4-plus', '例如 deepseek-chat / glm-4-plus')}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs outline-none focus:border-blue-500"
                    />
                  </label>
                </div>

                {currentPreset && currentPreset.models.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-slate-400">{tr('Models', '常用模型：')}</span>
                    {currentPreset.models.map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setProvModel(m)}
                        className={`rounded-md px-2 py-0.5 font-mono text-[11px] transition ${
                          provModel === m
                            ? 'bg-sky-100 text-sky-800'
                            : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}

                <label className="grid gap-1">
                  <span className="font-medium text-slate-700">{tr('Base URL (OpenAI compatible)', 'Base URL（OpenAI 兼容接口）')}</span>
                  <input
                    required
                    value={provBaseUrl}
                    onChange={(e) => setProvBaseUrl(e.target.value)}
                    placeholder="https://api.deepseek.com/v1"
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs outline-none focus:border-blue-500"
                  />
                </label>

                <label className="grid gap-1">
                  <span className="font-medium text-slate-700">
                    API Key{currentPreset?.needsKey === false ? tr(' (optional for local Ollama)', '（本机 Ollama 可留空）') : tr(' (stored in local data/providers.json)', '（仅保存在本机 data/providers.json）')}
                  </span>
                  <input
                    type="password"
                    required={currentPreset?.needsKey !== false}
                    value={provApiKey}
                    onChange={(e) => setProvApiKey(e.target.value)}
                    placeholder={currentPreset?.needsKey === false ? tr('Optional', '可留空') : 'sk-...'}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 font-mono text-xs outline-none focus:border-blue-500"
                  />
                </label>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] text-emerald-700">{testResult}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={testingProv || !provBaseUrl.trim() || !provModel.trim()}
                      onClick={() => void handleTestProvider()}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {testingProv ? tr('Testing…', '测试中…') : tr('Test connection', '测试连通')}
                    </button>
                    <button
                      type="submit"
                      disabled={savingProv}
                      className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-50"
                    >
                      {savingProv ? tr('Saving…', '保存中…') : tr('Save and add to project', '保存并拉入当前房间')}
                    </button>
                  </div>
                </div>
              </form>

              {/* Saved Providers */}
              {providers.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-slate-600">{tr('Saved API models', '已导入的国产 / API 模型')} ({providers.length})</div>
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200/90 bg-white">
                    {providers.map((p) => {
                      const inRoom = roomAgents.some((a) => a.providerId === p.id || a.name === p.name);
                      return (
                        <div key={p.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <AgentIcon clientType="api-model" size="sm" />
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-900">{p.name}</span>
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                                  {p.model}
                                </span>
                              </div>
                              <div className="truncate font-mono text-[10px] text-slate-400">
                                {p.baseUrl} {p.maskedKey ? `· ${p.maskedKey}` : tr(' · No key', '· 免 Key')}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={inRoom || !activeRoomId}
                              title={!activeRoomId ? tr('Select a project first', '请先选择项目') : undefined}
                              onClick={() =>
                                void joinProviderToRoom(p).catch((err) =>
                                  setError(err instanceof Error ? err.message : tr('Could not join the project', '加入项目失败')),
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-45"
                            >
                              <UserPlus className="h-3 w-3" />
                              {inRoom ? tr('Added', '已在房间') : tr('Add member', '加入房间')}
                            </button>
                            <button
                              type="button"
                              title={tr('Remove configuration', '删除配置')}
                              onClick={() => void handleDeleteProvider(p.id)}
                              className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'manual' && (
            <div className="space-y-4 text-xs">
              <RemoteTunnelCard compact onStatusChange={setTunnel} />
              <div className="flex flex-wrap gap-1.5">
                {CLIENTS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      setClient(c.id);
                      setAgentName(c.defaultName);
                      setRole(c.defaultRole);
                      setSkills(c.defaultSkills);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition ${
                      client === c.id
                        ? 'bg-slate-900 text-white'
                        : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <AgentIcon clientType={c.id} size="xs" />
                    {c.label}
                  </button>
                ))}
              </div>

              <div className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-3">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-800">{snippet.title}</span>
                  <CopyButton text={snippet.code} />
                </div>
                <pre className="overflow-x-auto rounded-lg bg-white p-2.5 font-mono text-[11px] text-slate-800">
                  {snippet.code}
                </pre>
                <p className="text-[11px] text-slate-500">{snippet.note}</p>
              </div>

              <div className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-3">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-800">{tr('Startup prompt', '入座启动口令')}</span>
                  <CopyButton text={startupPrompt} label={tr('Copy prompt', '复制口令')} />
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg bg-white p-2.5 text-[11px] text-slate-700">
                  {startupPrompt}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
