import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type TunnelMode = 'none' | 'cloudflare' | 'tailscale';

export interface TunnelStatus {
  activeMode: TunnelMode;
  publicOrigin: string | null;
  mcpUrl: string | null;
  sseUrl: string | null;
  starting: boolean;
  installing: boolean;
  lastError: string | null;
  cloudflaredInstalled: boolean;
  tailscaleInstalled: boolean;
  tailscaleDomain: string | null;
  tailscaleFunnelActive: boolean;
}

let cfChild: ChildProcess | null = null;
let cfOrigin: string | null = null;
let cfStarting = false;
let cfInstalling = false;
let lastError: string | null = null;

function findExecutable(names: string[], extraPaths: string[] = []): string | null {
  const home = os.homedir();
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d));
  const candidates: string[] = [
    ...extraPaths,
    ...names.flatMap((n) => [
      path.join(home, '.local', 'bin', n),
      path.join('/opt/homebrew/bin', n),
      path.join('/usr/local/bin', n),
      path.join('/usr/bin', n),
      ...pathDirs.map((d) => path.join(d, n)),
    ]),
  ];
  for (const candidate of new Set(candidates)) {
    try {
      fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export function findCloudflared(): string | null {
  return findExecutable(
    process.platform === 'win32' ? ['cloudflared.exe', 'cloudflared'] : ['cloudflared'],
    process.platform === 'win32'
      ? [
          path.join(os.homedir(), '.local', 'bin', 'cloudflared.exe'),
          'C:\\Program Files\\cloudflared\\cloudflared.exe',
          'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
        ]
      : [],
  );
}

export function findTailscale(): string | null {
  return findExecutable(
    process.platform === 'win32' ? ['tailscale.exe', 'tailscale'] : ['tailscale'],
    process.platform === 'win32'
      ? ['C:\\Program Files\\Tailscale\\tailscale.exe']
      : ['/Applications/Tailscale.app/Contents/MacOS/Tailscale'],
  );
}

async function inspectTailscale(): Promise<{
  installed: boolean;
  domain: string | null;
  funnelActive: boolean;
}> {
  const bin = findTailscale();
  if (!bin) return { installed: false, domain: null, funnelActive: false };
  let domain: string | null = null;
  let funnelActive = false;
  try {
    const { stdout } = await execFileAsync(bin, ['status', '--json'], { timeout: 2500 });
    const data = JSON.parse(stdout) as { Self?: { DNSName?: string } };
    const raw = data?.Self?.DNSName?.trim().replace(/\.$/, '');
    if (raw) domain = raw;
  } catch {
    // Tailscale installed but not logged in or daemon stopped
  }
  if (domain) {
    try {
      const { stdout } = await execFileAsync(bin, ['funnel', 'status'], { timeout: 2500 });
      if (/Funnel on/i.test(stdout) && /4321/.test(stdout)) {
        funnelActive = true;
      }
    } catch {
      // ignore
    }
  }
  return { installed: true, domain, funnelActive };
}

export async function getTunnelStatus(accessToken?: string): Promise<TunnelStatus> {
  const cfBin = findCloudflared();
  const ts = await inspectTailscale();
  const activeMode: TunnelMode = cfOrigin
    ? 'cloudflare'
    : ts.funnelActive && ts.domain
      ? 'tailscale'
      : 'none';
  const publicOrigin =
    activeMode === 'cloudflare'
      ? cfOrigin
      : activeMode === 'tailscale' && ts.domain
        ? `https://${ts.domain}`
        : null;
  const suffix = accessToken ? `?token=${encodeURIComponent(accessToken)}` : '';
  return {
    activeMode,
    publicOrigin,
    mcpUrl: publicOrigin ? `${publicOrigin}/mcp${suffix}` : null,
    sseUrl: publicOrigin ? `${publicOrigin}/sse${suffix}` : null,
    starting: cfStarting,
    installing: cfInstalling,
    lastError,
    cloudflaredInstalled: Boolean(cfBin),
    tailscaleInstalled: ts.installed,
    tailscaleDomain: ts.domain,
    tailscaleFunnelActive: ts.funnelActive,
  };
}

export async function installCloudflaredBinary(): Promise<{ ok: true; path: string }> {
  const existing = findCloudflared();
  if (existing) return { ok: true, path: existing };
  if (cfInstalling) throw new Error('正在下载 cloudflared，请稍候…');
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new Error('请从 https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ 安装 cloudflared');
  }
  cfInstalling = true;
  lastError = null;
  if (process.platform === 'win32') {
    const winArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-${winArch}.exe`;
    const destDir = path.join(os.homedir(), '.local', 'bin');
    const destBin = path.join(destDir, 'cloudflared.exe');
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(90000) });
      if (!res.ok) throw new Error(`下载 cloudflared 失败 (${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(destBin, buf);
      return { ok: true, path: destBin };
    } catch (err) {
      lastError = err instanceof Error ? err.message : '安装 cloudflared 失败';
      throw new Error(lastError);
    } finally {
      cfInstalling = false;
    }
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${arch}.tgz`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-cf-'));
  const tgzPath = path.join(tmpDir, 'cloudflared.tgz');
  const destDir = path.join(os.homedir(), '.local', 'bin');
  const destBin = path.join(destDir, 'cloudflared');
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`下载 cloudflared 失败 (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(tgzPath, buf);
    await execFileAsync('tar', ['-xzf', tgzPath, '-C', tmpDir], { timeout: 20000 });
    const extracted = path.join(tmpDir, 'cloudflared');
    if (!fs.existsSync(extracted)) throw new Error('解压后未找到 cloudflared 可执行文件');
    fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
    fs.copyFileSync(extracted, destBin);
    fs.chmodSync(destBin, 0o755);
    return { ok: true, path: destBin };
  } catch (err) {
    lastError = err instanceof Error ? err.message : '安装 cloudflared 失败';
    throw new Error(lastError);
  } finally {
    cfInstalling = false;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function stopCloudflareTunnel() {
  if (cfChild) {
    try {
      cfChild.kill('SIGTERM');
    } catch {}
    cfChild = null;
  }
  cfOrigin = null;
  cfStarting = false;
}

export async function startCloudflareTunnel(port: number): Promise<string> {
  if (cfOrigin && cfChild && !cfChild.killed) return cfOrigin;
  const bin = findCloudflared();
  if (!bin) throw new Error('本机尚未安装 cloudflared，请先点击「一键下载并开启」。');
  stopCloudflareTunnel();
  cfStarting = true;
  lastError = null;

  return new Promise<string>((resolve, reject) => {
    const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cfChild = child;
    let settled = false;
    let logs = '';

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        stopCloudflareTunnel();
        lastError = '等待 Cloudflare 隧道地址超时，请检查本机网络后重试。';
        reject(new Error(lastError));
      }
    }, 25000);

    const inspectChunk = (chunk: string) => {
      logs += chunk;
      const match = chunk.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        cfOrigin = match[0];
        cfStarting = false;
        resolve(match[0]);
      }
    };

    child.stdout?.setEncoding('utf8').on('data', inspectChunk);
    child.stderr?.setEncoding('utf8').on('data', inspectChunk);

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        stopCloudflareTunnel();
        lastError = err.message;
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (cfChild === child) {
        cfChild = null;
        cfOrigin = null;
        cfStarting = false;
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        lastError = `Cloudflare 隧道启动失败 (exit ${code}): ${logs.slice(-200).trim()}`;
        reject(new Error(lastError));
      }
    });
  });
}

export async function startTailscaleFunnel(port: number): Promise<string> {
  const bin = findTailscale();
  if (!bin) throw new Error('未检测到本机 Tailscale，请先安装并登录 Tailscale，或改用免注册的 Cloudflare 隧道。');
  const ts = await inspectTailscale();
  if (!ts.domain) throw new Error('本机 Tailscale 尚未登录或未启用 MagicDNS，请先打开 Tailscale 登录。');
  lastError = null;
  try {
    await execFileAsync(bin, ['funnel', '--bg', String(port)], { timeout: 15000 });
    return `https://${ts.domain}`;
  } catch (err) {
    lastError =
      err instanceof Error
        ? `开启 Tailscale Funnel 失败：${err.message}`
        : '开启 Tailscale Funnel 失败，请确认已在 Tailscale 控制台启用 Funnel。';
    throw new Error(lastError);
  }
}

export async function stopAllTunnels(): Promise<void> {
  stopCloudflareTunnel();
  const bin = findTailscale();
  if (bin) {
    const ts = await inspectTailscale();
    if (ts.funnelActive) {
      await execFileAsync(bin, ['funnel', '--https=443', 'off'], { timeout: 8000 }).catch(() => {});
    }
  }
  lastError = null;
}

process.once('exit', () => {
  stopCloudflareTunnel();
});
