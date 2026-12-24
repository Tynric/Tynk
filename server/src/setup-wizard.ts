import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getExtraBinDirs } from './cli-binary.js';
import { detectInstalledClis } from './cli-runner.js';

const execFileAsync = promisify(execFile);

export type SetupClientId =
  | 'claude-code'
  | 'codex'
  | 'gemini-cli'
  | 'qwen-code'
  | 'kimi-code'
  | 'grok'
  | 'cursor'
  | 'antigravity';

export interface ClientSetupStatus {
  id: SetupClientId;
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

const MCP_URL = 'http://127.0.0.1:' + Number(process.env.PORT || 4321) + '/mcp';
const SERVER_KEY = 'roundtable-hub';

interface ClientSpec {
  id: SetupClientId;
  label: string;
  defaultName: string;
  cliKey: keyof ReturnType<typeof detectInstalledClis> | null;
  configPath: () => string;
  format: 'json' | 'toml';
  jsonEntry: () => Record<string, unknown>;
  installCmd: string | null;
  loginCmd: string | null;
}

const home = () => os.homedir();

const isWin = process.platform === 'win32';
const npmInstallCmd = (pkg: string) =>
  isWin
    ? `npm install -g ${pkg} && echo. && echo 安装完成！请重新点 Tynk 里的「重新检测」`
    : `mkdir -p "$HOME/.local" && npm install -g --prefix "$HOME/.local" ${pkg} && echo "\\n安装完成！请重新点 Tynk 里的『重新检测』"`;
const cliLoginCmd = (cmd: string) =>
  isWin ? cmd : `PATH="$HOME/.local/bin:$PATH" ${cmd}`;

const SPECS: ClientSpec[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    defaultName: 'Claude',
    cliKey: 'claude',
    configPath: () => path.join(home(), '.claude.json'),
    format: 'json',
    jsonEntry: () => ({ type: 'http', url: MCP_URL }),
    installCmd: npmInstallCmd('@anthropic-ai/claude-code'),
    loginCmd: cliLoginCmd('claude auth login'),
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    defaultName: 'Codex',
    cliKey: 'codex',
    configPath: () => path.join(home(), '.codex', 'config.toml'),
    format: 'toml',
    jsonEntry: () => ({ url: MCP_URL }),
    installCmd: npmInstallCmd('@openai/codex'),
    loginCmd: cliLoginCmd('codex login'),
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    defaultName: 'Gemini',
    cliKey: 'gemini',
    configPath: () => path.join(home(), '.gemini', 'settings.json'),
    format: 'json',
    jsonEntry: () => ({ httpUrl: MCP_URL }),
    installCmd: npmInstallCmd('@google/gemini-cli'),
    loginCmd: cliLoginCmd('gemini'),
  },
  {
    id: 'qwen-code',
    label: '通义千问 Qwen Code',
    defaultName: 'Qwen',
    cliKey: 'qwen',
    configPath: () => path.join(home(), '.qwen', 'settings.json'),
    format: 'json',
    jsonEntry: () => ({ httpUrl: MCP_URL }),
    installCmd: npmInstallCmd('@qwen-code/qwen-code'),
    loginCmd: isWin
      ? 'echo 提示：进入 Qwen Code 后输入 /auth 选择登录方式或填入 API Key && qwen'
      : 'echo "提示：进入 Qwen Code 后输入 /auth 选择登录方式或填入 API Key" && PATH="$HOME/.local/bin:$PATH" qwen',
  },
  {
    id: 'kimi-code',
    label: 'Kimi Code CLI',
    defaultName: 'Kimi',
    cliKey: 'kimi',
    configPath: () => path.join(home(), '.kimi-code', 'mcp.json'),
    format: 'json',
    jsonEntry: () => ({ url: MCP_URL }),
    installCmd: npmInstallCmd('@moonshot-ai/kimi-code'),
    loginCmd: cliLoginCmd('kimi login'),
  },
  {
    id: 'grok',
    label: 'Grok CLI',
    defaultName: 'Grok',
    cliKey: 'grok',
    configPath: () => path.join(home(), '.grok', 'config.toml'),
    format: 'toml',
    jsonEntry: () => ({ url: MCP_URL }),
    installCmd: null,
    loginCmd: cliLoginCmd('grok login'),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    defaultName: 'Cursor',
    cliKey: null,
    configPath: () => path.join(home(), '.cursor', 'mcp.json'),
    format: 'json',
    jsonEntry: () => ({ url: MCP_URL }),
    installCmd: null,
    loginCmd: null,
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    defaultName: 'Antigravity',
    cliKey: 'agy',
    configPath: () => path.join(home(), '.gemini', 'antigravity', 'mcp_config.json'),
    format: 'json',
    jsonEntry: () => ({ serverUrl: MCP_URL }),
    installCmd: null,
    loginCmd: isWin
      ? 'echo === Switch Antigravity CLI Account === && (agy logout || rem) && agy login'
      : 'echo "=== 切换 Antigravity CLI 账号（登录完成后可回 Tynk 点刷新额度）===" && (PATH="$HOME/.local/bin:$PATH" agy logout || true) && PATH="$HOME/.local/bin:$PATH" agy login',
  },
];

function inspectJsonMcp(filePath: string): { configured: boolean; mismatch: boolean; url: string | null } {
  try {
    if (!fs.existsSync(filePath)) return { configured: false, mismatch: false, url: null };
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      mcpServers?: Record<string, Record<string, unknown>>;
    };
    const entry = raw?.mcpServers?.[SERVER_KEY];
    if (!entry || typeof entry !== 'object') return { configured: false, mismatch: false, url: null };
    const url =
      (typeof entry.url === 'string' && entry.url.trim()) ||
      (typeof entry.httpUrl === 'string' && entry.httpUrl.trim()) ||
      (typeof entry.serverUrl === 'string' && entry.serverUrl.trim()) ||
      null;
    if (!url) return { configured: true, mismatch: false, url: null };
    const matches = url.replace(/\/+$/, '') === MCP_URL.replace(/\/+$/, '');
    return { configured: matches, mismatch: !matches, url };
  } catch {
    return { configured: false, mismatch: false, url: null };
  }
}

const TOML_SECTION_RE = new RegExp(
  `(?:^|\\r?\\n)\\[mcp_servers\\.(?:"${SERVER_KEY}"|${SERVER_KEY})\\][\\s\\S]*?(?=\\r?\\n\\[|$)`,
);

function inspectTomlMcp(filePath: string): { configured: boolean; mismatch: boolean; url: string | null } {
  try {
    if (!fs.existsSync(filePath)) return { configured: false, mismatch: false, url: null };
    const content = fs.readFileSync(filePath, 'utf8');
    const match = TOML_SECTION_RE.exec(content);
    if (!match) return { configured: false, mismatch: false, url: null };
    const urlMatch = /^\s*url\s*=\s*"([^"]+)"/m.exec(match[0]);
    const url = urlMatch?.[1]?.trim() || null;
    if (!url) return { configured: true, mismatch: false, url: null };
    const matches = url.replace(/\/+$/, '') === MCP_URL.replace(/\/+$/, '');
    return { configured: matches, mismatch: !matches, url };
  } catch {
    return { configured: false, mismatch: false, url: null };
  }
}

function writeFileAtomic(filePath: string, content: string) {
  const tmp = `${filePath}.tynk-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function inspectSetupEnvironment(): {
  mcpUrl: string;
  clients: ClientSetupStatus[];
  ollamaAvailable: boolean;
} {
  const clis = detectInstalledClis(true);
  const clients: ClientSetupStatus[] = SPECS.map((spec) => {
    const cfgPath = spec.configPath();
    const configExists = fs.existsSync(cfgPath);
    const cliPath = spec.cliKey ? clis[spec.cliKey] : null;
    const mcpState = spec.format === 'toml' ? inspectTomlMcp(cfgPath) : inspectJsonMcp(cfgPath);
    const viaFallback: 'antigravity' | undefined =
      !cliPath && (spec.id === 'claude-code' || spec.id === 'gemini-cli') && clis.agy
        ? 'antigravity'
        : undefined;
    return {
      id: spec.id,
      label: spec.label,
      defaultName: spec.defaultName,
      cliInstalled:
        Boolean(cliPath) ||
        (spec.id === 'cursor' &&
          (fs.existsSync('/Applications/Cursor.app') ||
            (Boolean(process.env.LOCALAPPDATA) &&
              fs.existsSync(path.join(process.env.LOCALAPPDATA!, 'Programs', 'cursor', 'Cursor.exe'))))),
      ...(viaFallback ? { viaFallback } : {}),
      cliPath,
      configPath: cfgPath,
      configExists,
      mcpConfigured: mcpState.configured,
      ...(mcpState.mismatch ? { mcpMismatch: true, configuredUrl: mcpState.url } : {}),
      installCmd: spec.installCmd,
      loginCmd: spec.loginCmd,
    };
  });
  return {
    mcpUrl: MCP_URL,
    clients,
    ollamaAvailable: false,
  };
}

function backupIfExists(filePath: string) {
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, `${filePath}.tynk.bak`);
    } catch {
      // Ignore backup failure
    }
  }
}

export function configureClientMcp(
  clientId: SetupClientId,
  action: 'install' | 'remove',
): { ok: true; configPath: string; mcpConfigured: boolean } {
  const spec = SPECS.find((s) => s.id === clientId);
  if (!spec) throw new Error('不支持的客户端类型');
  const filePath = spec.configPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  if (spec.format === 'json') {
    let data: Record<string, unknown> = {};
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) {
        try {
          const parsed = JSON.parse(content);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            data = parsed as Record<string, unknown>;
          } else {
            throw new Error('配置文件不是 JSON 对象');
          }
        } catch {
          throw new Error(`无法解析现有配置 ${filePath}，请先手动检查 JSON 语法`);
        }
      }
    }
    backupIfExists(filePath);
    const servers =
      data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
        ? { ...(data.mcpServers as Record<string, unknown>) }
        : {};
    if (action === 'install') {
      servers[SERVER_KEY] = spec.jsonEntry();
    } else {
      delete servers[SERVER_KEY];
    }
    data.mcpServers = servers;
    writeFileAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
    return { ok: true, configPath: filePath, mcpConfigured: action === 'install' };
  }

  // TOML (Codex / Grok)
  let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n') : '';
  backupIfExists(filePath);
  const block = `[mcp_servers."${SERVER_KEY}"]\nurl = "${MCP_URL}"\n`;
  if (TOML_SECTION_RE.test(content)) {
    content = content.replace(TOML_SECTION_RE, action === 'install' ? `\n${block.trimEnd()}` : '');
  } else if (action === 'install') {
    content = `${content.trimEnd()}${content.trim() ? '\n\n' : ''}${block}`;
  }
  writeFileAtomic(filePath, content.replace(/\n{3,}/g, '\n\n').trimStart());
  return { ok: true, configPath: filePath, mcpConfigured: action === 'install' };
}

export async function openTerminalSetupCommand(
  clientId: SetupClientId,
  kind: 'install' | 'login',
): Promise<{ ok: true; command: string }> {
  const spec = SPECS.find((s) => s.id === clientId);
  if (!spec) throw new Error('不支持的客户端类型');
  const cmd = kind === 'install' ? spec.installCmd : spec.loginCmd;
  if (!cmd) throw new Error(`${spec.label} 暂不支持终端${kind === 'install' ? '安装' : '登录'}命令`);
  if (process.platform === 'win32') {
    await execFileAsync('cmd.exe', ['/c', 'start', 'Tynk CLI Setup', 'cmd.exe', '/k', cmd]);
    return { ok: true, command: cmd };
  }
  if (process.platform !== 'darwin') {
    throw new Error(`请在终端手动运行：${cmd}`);
  }
  const extraPath = getExtraBinDirs().join(':');
  const scriptPath = path.join(os.tmpdir(), `tynk-setup-${spec.id}-${kind}-${crypto.randomBytes(4).toString('hex')}.command`);
  fs.writeFileSync(
    scriptPath,
    `#!/bin/zsh -l\nset -u\nexport PATH="${extraPath}:$PATH"\n${cmd}\n`,
    { mode: 0o700 },
  );
  try {
    await execFileAsync('osascript', [
      '-e',
      'tell application "Terminal" to activate',
      '-e',
      `tell application "Terminal" to do script ${JSON.stringify(`'${scriptPath.replace(/'/g, `'\\''`)}'`)}`,
    ]);
  } catch {
    await execFileAsync('/usr/bin/open', ['-a', 'Terminal', scriptPath]);
  }
  return { ok: true, command: cmd };
}
