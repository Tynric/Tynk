const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  WebContentsView,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  session,
  shell,
} = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.TYNK_PORT || process.env.PORT || 4321);
const HUB_URL = `http://127.0.0.1:${PORT}`;
const BRIDGE_TOKEN = crypto.randomBytes(24).toString('hex');
const MUSE_LOGIN_BAR_HEIGHT = 56;
const MUSE_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';

const museLoginControllers = new Map();

function mergeNoProxy(existing) {
  const required = ['127.0.0.1', 'localhost', '::1'];
  const items = String(existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(items.map((s) => s.toLowerCase()));
  for (const host of required) {
    if (!seen.has(host)) {
      items.push(host);
      seen.add(host);
    }
  }
  return items.join(',');
}

function parseElectronProxyResult(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return { raw: '', proxyUrl: null, socksOnly: false };
  let sawSocks = false;
  for (const segment of raw.split(';')) {
    const part = segment.trim();
    if (!part) continue;
    const match = /^([A-Za-z0-9_-]+)\s+(.+)$/.exec(part);
    if (!match) continue;
    const scheme = match[1].toUpperCase();
    const target = match[2].trim().replace(/^\/+|\/+$/g, '');
    if (!target) continue;
    if (scheme === 'PROXY' || scheme === 'HTTP') {
      const proxyUrl = /^https?:\/\//i.test(target) ? target : `http://${target}`;
      return { raw, proxyUrl, socksOnly: false };
    }
    if (scheme === 'HTTPS') {
      const proxyUrl = /^https?:\/\//i.test(target) ? target : `https://${target}`;
      return { raw, proxyUrl, socksOnly: false };
    }
    if (scheme === 'SOCKS' || scheme === 'SOCKS4' || scheme === 'SOCKS5') {
      sawSocks = true;
    }
  }
  return { raw, proxyUrl: null, socksOnly: sawSocks };
}

async function resolveSystemProxy(targetUrl = 'https://muse.ai/') {
  try {
    const raw = await session.defaultSession.resolveProxy(targetUrl);
    return parseElectronProxyResult(raw);
  } catch {
    return { raw: '', proxyUrl: null, socksOnly: false };
  }
}

function notifyMainWindow(eventName, detail) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    void mainWindow.webContents.executeJavaScript(
      `window.dispatchEvent(new CustomEvent(${JSON.stringify(eventName)}, { detail: ${JSON.stringify(detail)} }));`,
    );
  } catch {
    // ignore
  }
}

app.setName('Tynk');

let mainWindow = null;
let tray = null;
let rebuildTrayMenu = null;
let hubChild = null;
let hubExitedEarly = null;
let bridgeServer = null;
let bridgePort = 0;
let isQuitting = false;
let keepRunningOnClose = false;

if (process.platform === 'win32') {
  app.setAppUserModelId('com.tynk.desktop');
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

function getHubRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'hub');
  }
  return path.resolve(__dirname, '..');
}

function getDataDirs() {
  const base = app.isPackaged
    ? app.getPath('userData')
    : path.resolve(__dirname, '..');
  const dataDir = path.join(base, 'data');
  const serverCwd = path.join(base, 'server');
  const logsDir = path.join(dataDir, 'logs');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(serverCwd, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  return { dataDir, serverCwd, logsDir };
}

function getAppIcon() {
  const png = path.join(__dirname, 'build', 'icon.png');
  return nativeImage.createFromPath(png);
}

async function isHubHealthy() {
  try {
    const res = await fetch(`${HUB_URL}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForHub(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hubExitedEarly) {
      throw new Error(`本地服务提前退出 (code=${hubExitedEarly.code}, signal=${hubExitedEarly.signal})`);
    }
    if (await isHubHealthy()) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

function startDesktopBridge() {
  return new Promise((resolve, reject) => {
    bridgeServer = http.createServer(async (req, res) => {
      const sendJson = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      if (req.method !== 'POST' || req.headers['x-tynk-bridge-token'] !== BRIDGE_TOKEN) {
        return sendJson(403, { ok: false, error: 'forbidden' });
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }

      try {
        if (req.url === '/pick-folder') {
          const result = await dialog.showOpenDialog(mainWindow || undefined, {
            title: '选择要绑定到项目的本机文件夹',
            properties: ['openDirectory', 'createDirectory'],
          });
          if (result.canceled || !result.filePaths.length) {
            return sendJson(200, { ok: false, cancelled: true });
          }
          return sendJson(200, { ok: true, path: result.filePaths[0] });
        }

        if (req.url === '/pick-image') {
          const result = await dialog.showOpenDialog(mainWindow || undefined, {
            title: '选择头像图片',
            properties: ['openFile'],
            filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
          });
          if (result.canceled || !result.filePaths.length) {
            return sendJson(200, { ok: false, cancelled: true });
          }
          const img = nativeImage.createFromPath(result.filePaths[0]);
          if (img.isEmpty()) {
            return sendJson(400, { ok: false, error: '无法读取所选图片' });
          }
          const size = img.getSize();
          const maxSide = 200;
          const resized =
            size.width > maxSide || size.height > maxSide
              ? img.resize(
                  size.width >= size.height ? { width: maxSide } : { height: maxSide },
                )
              : img;
          const dataUrl = `data:image/jpeg;base64,${resized.toJPEG(85).toString('base64')}`;
          return sendJson(200, { ok: true, dataUrl });
        }

        if (req.url === '/muse-login') {
          openMuseLoginWindow({
            port: Number(body.port) || PORT,
            name: typeof body.name === 'string' ? body.name : 'Muse',
            id: typeof body.id === 'string' ? body.id : undefined,
          });
          return sendJson(200, { ok: true });
        }

        if (req.url === '/resolve-proxy') {
          const targetUrl =
            typeof body.url === 'string' && /^https?:\/\//i.test(body.url.trim())
              ? body.url.trim()
              : 'https://muse.ai/';
          const resolved = await resolveSystemProxy(targetUrl);
          return sendJson(200, { ok: true, ...resolved });
        }

        return sendJson(404, { ok: false, error: 'unknown_endpoint' });
      } catch (err) {
        return sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });

    bridgeServer.on('error', reject);
    bridgeServer.listen(0, '127.0.0.1', () => {
      bridgePort = bridgeServer.address().port;
      resolve();
    });
  });
}

async function collectMuseCookies(loginSession) {
  const seen = new Set();
  const pairs = [];
  const names = [];
  const nowSec = Date.now() / 1000;

  const pushCookie = (c) => {
    if (!c || !c.name || !c.value) return;
    if (typeof c.expirationDate === 'number' && c.expirationDate > 0 && c.expirationDate < nowSec) {
      return;
    }
    if (seen.has(c.name)) return;
    seen.add(c.name);
    names.push(c.name);
    pairs.push(`${c.name}=${c.value}`);
  };

  // Prefer Chromium's exact domain/path/secure-matched cookies for https://muse.ai/ first
  try {
    const primary = await loginSession.cookies.get({ url: 'https://muse.ai/' });
    for (const c of primary) pushCookie(c);
  } catch {
    // fallback below
  }

  // Supplement with any remaining muse.ai / .muse.ai cookies
  try {
    const allCookies = await loginSession.cookies.get({});
    for (const c of allCookies) {
      const d = (c.domain || '').toLowerCase();
      if (d === 'muse.ai' || d.endsWith('.muse.ai')) {
        pushCookie(c);
      }
    }
  } catch {
    // ignore
  }

  const cookieHeader = pairs.join('; ');
  const hasSessionHint = names.some((n) => /^(hatch_sess|__host-hatch|session|auth)/i.test(n));
  return { cookieHeader, names, hasSessionHint };
}

function openMuseLoginWindow({ port, name, id }) {
  // Non-persistent in-memory partition: clean incognito session per login, no disk leftovers
  const partition = `muse-login-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const loginSession = session.fromPartition(partition);
  loginSession.setUserAgent(MUSE_CHROME_UA);

  const win = new BrowserWindow({
    width: 940,
    height: 760,
    minWidth: 560,
    minHeight: 620,
    title: `登录 Meta Muse（${name}）· 独立无痕会话`,
    icon: getAppIcon(),
    autoHideMenuBar: true,
    backgroundColor: '#f6f8fc',
    webPreferences: {
      preload: path.join(__dirname, 'muse-login-preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const museView = new WebContentsView({
    webPreferences: {
      session: loginSession,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  museView.webContents.setUserAgent(MUSE_CHROME_UA);
  win.contentView.addChildView(museView);

  const layoutMuseView = () => {
    if (win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    museView.setBounds({
      x: 0,
      y: MUSE_LOGIN_BAR_HEIGHT,
      width: Math.max(200, width),
      height: Math.max(120, height - MUSE_LOGIN_BAR_HEIGHT),
    });
  };
  layoutMuseView();
  win.on('resize', layoutMuseView);

  const childPopups = new Set();
  const IDLE_STATUS = '独立无痕登录窗口：完成登录后会自动导入 Tynk，也可随时点击右侧按钮手动导入';
  let currentBarState = { kind: 'idle', checking: false, canSaveUnverified: false, text: IDLE_STATUS };

  const pushBarState = (next) => {
    currentBarState = { ...currentBarState, ...next };
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('tynk:muse-login-state', currentBarState);
    }
  };

  win.webContents.once('did-finish-load', () => {
    pushBarState(currentBarState);
  });

  let imported = false;
  let checking = false;
  let lastRejectedUnauthCookie = '';
  let lastFailedCookie = '';
  let autoRetryCount = 0;
  let nextAutoRetryAt = 0;
  let debounceTimer = null;

  const scheduleDebouncedCheck = (delayMs = 700) => {
    if (imported || win.isDestroyed()) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void tryImportCookies({ manual: false });
    }, delayMs);
  };

  const tryImportCookies = async ({ manual = false, allowUnverified = false } = {}) => {
    if (imported || checking || win.isDestroyed()) return;
    const { cookieHeader, hasSessionHint } = await collectMuseCookies(loginSession);

    if (!cookieHeader) {
      if (manual || allowUnverified) {
        pushBarState({
          kind: 'error',
          checking: false,
          canSaveUnverified: false,
          text: '暂未检测到 Muse 登录 Cookie，请先在下方完成页面登录再点导入。',
        });
      }
      return;
    }

    if (!manual && !allowUnverified) {
      if (cookieHeader === lastRejectedUnauthCookie) return;
      if (cookieHeader === lastFailedCookie) {
        if (autoRetryCount >= 3 || Date.now() < nextAutoRetryAt) return;
      }
    }

    checking = true;
    const showProgress = manual || allowUnverified || hasSessionHint;
    if (showProgress) {
      pushBarState({
        kind: 'checking',
        checking: true,
        text: allowUnverified
          ? '正在验证登录态并保存账号到 Tynk…'
          : '检测到 Muse 登录态，正在验证并唤醒云端主机（首次可能需 15–40 秒）…',
      });
    }

    try {
      const payload = { name, cookieInput: cookieHeader };
      if (id) payload.id = id;
      if (allowUnverified) payload.allowUnverified = true;

      const res = await fetch(`http://127.0.0.1:${port}/api/muse-cloud/accounts/import-and-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(90000),
      });
      const json = await res.json().catch(() => null);

      if (res.ok && json && json.ok) {
        imported = true;
        clearInterval(timer);
        if (debounceTimer) clearTimeout(debounceTimer);
        pushBarState({
          kind: 'success',
          checking: false,
          canSaveUnverified: false,
          text: json.savedUnverified
            ? '✅ 登录态已保存到 Tynk（主机仍在唤醒中，可稍后点测试握手），正在关闭窗口…'
            : '✅ 登录成功并已通过 Noise_XX 握手！正在自动关闭窗口…',
        });
        notifyMainWindow('tynk-muse-login-result', {
          ok: true,
          savedUnverified: Boolean(json.savedUnverified),
          warning: typeof json.warning === 'string' ? json.warning : undefined,
          account: json.account || null,
        });
        setTimeout(() => {
          if (!win.isDestroyed()) win.close();
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        }, 900);
        return;
      }

      const errMsg =
        (json && typeof json.error === 'string' && json.error) || `HTTP ${res.status} 导入校验未通过`;
      const authVerified = Boolean(json && json.authVerified);
      const networkError = Boolean(json && json.networkError);

      if (!authVerified && !networkError && res.status === 400) {
        // Cookies do not contain an authenticated session yet
        lastRejectedUnauthCookie = cookieHeader;
        if (manual || allowUnverified) {
          pushBarState({
            kind: 'error',
            checking: false,
            canSaveUnverified: false,
            text: `尚未检测到有效登录态：${errMsg}`,
          });
        } else if (showProgress) {
          pushBarState({
            kind: 'idle',
            checking: false,
            canSaveUnverified: false,
            text: IDLE_STATUS,
          });
        }
      } else {
        // Auth succeeded (VM/handshake failed) or transient network/proxy error: allow retry!
        if (cookieHeader !== lastFailedCookie) {
          lastFailedCookie = cookieHeader;
          autoRetryCount = 1;
        } else {
          autoRetryCount += 1;
        }
        nextAutoRetryAt = Date.now() + 8000;
        pushBarState({
          kind: 'error',
          checking: false,
          canSaveUnverified: authVerified,
          text: authVerified
            ? `已识别登录态，但云端握手失败：${errMsg}`
            : `自动导入失败：${errMsg}`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cookieHeader !== lastFailedCookie) {
        lastFailedCookie = cookieHeader;
        autoRetryCount = 1;
      } else {
        autoRetryCount += 1;
      }
      nextAutoRetryAt = Date.now() + 8000;
      if (manual || allowUnverified || hasSessionHint) {
        pushBarState({
          kind: 'error',
          checking: false,
          text: `连接本地 Tynk 服务超时或异常：${msg}（可点击右侧重试）`,
        });
      }
    } finally {
      checking = false;
    }
  };

  museView.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 560,
          height: 700,
          parent: win,
          icon: getAppIcon(),
          autoHideMenuBar: true,
          webPreferences: {
            session: loginSession,
            nodeIntegration: false,
            contextIsolation: true,
          },
        },
      };
    }
    return { action: 'deny' };
  });

  museView.webContents.on('did-create-window', (childWin) => {
    childPopups.add(childWin);
    childWin.webContents.setUserAgent(MUSE_CHROME_UA);
    childWin.webContents.on('did-navigate', () => scheduleDebouncedCheck(800));
    childWin.on('closed', () => {
      childPopups.delete(childWin);
      scheduleDebouncedCheck(500);
    });
  });

  museView.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = input.control || input.meta;
    if ((mod && !input.alt && !input.shift && input.key.toLowerCase() === 'r') || input.key === 'F5') {
      event.preventDefault();
      museView.webContents.reload();
      return;
    }
    if ((mod && input.shift && input.key.toLowerCase() === 'i') || input.key === 'F12') {
      event.preventDefault();
      museView.webContents.toggleDevTools();
    }
  });

  const onCookieChanged = (_event, cookie) => {
    const d = (cookie?.domain || '').toLowerCase();
    if (d === 'muse.ai' || d.endsWith('.muse.ai')) {
      autoRetryCount = 0;
      nextAutoRetryAt = 0;
      scheduleDebouncedCheck(700);
    }
  };
  loginSession.cookies.on('changed', onCookieChanged);

  museView.webContents.on('did-navigate', () => scheduleDebouncedCheck(600));
  museView.webContents.on('did-navigate-in-page', () => scheduleDebouncedCheck(600));
  museView.webContents.on('did-finish-load', () => scheduleDebouncedCheck(600));

  const senderId = win.webContents.id;
  museLoginControllers.set(senderId, {
    triggerImport: () => {
      lastRejectedUnauthCookie = '';
      lastFailedCookie = '';
      autoRetryCount = 0;
      nextAutoRetryAt = 0;
      void tryImportCookies({ manual: true });
    },
    saveCookieOnly: () => {
      lastRejectedUnauthCookie = '';
      lastFailedCookie = '';
      void tryImportCookies({ manual: true, allowUnverified: true });
    },
    copyCookie: async () => {
      const { cookieHeader } = await collectMuseCookies(loginSession);
      if (!cookieHeader) {
        return { ok: false, error: '暂未检测到 Muse Cookie，请先完成登录。' };
      }
      clipboard.writeText(cookieHeader);
      return { ok: true };
    },
  });

  const timer = setInterval(() => void tryImportCookies({ manual: false }), 2500);

  win.on('closed', () => {
    clearInterval(timer);
    if (debounceTimer) clearTimeout(debounceTimer);
    museLoginControllers.delete(senderId);
    try {
      loginSession.cookies.removeListener('changed', onCookieChanged);
    } catch {
      // ignore
    }
    for (const popup of childPopups) {
      if (!popup.isDestroyed()) popup.close();
    }
    childPopups.clear();
    void loginSession.clearStorageData().catch(() => undefined);
    if (!imported) {
      notifyMainWindow('tynk-muse-login-result', { ok: false, cancelled: true });
    }
  });

  void win.loadFile(path.join(__dirname, 'muse-login-bar.html'));
  void museView.webContents.loadURL('https://muse.ai/');
}

function resolveNodeRuntime() {
  if (app.isPackaged) {
    const bundledNode = path.join(
      process.resourcesPath,
      'node',
      process.platform === 'win32' ? 'node.exe' : 'node',
    );
    if (fs.existsSync(bundledNode)) {
      return { command: bundledNode, runAsNode: false };
    }
  }
  return { command: process.execPath, runAsNode: true };
}

async function startLocalHub() {
  if (await isHubHealthy()) return true;
  const hubRoot = getHubRoot();
  const entry = path.join(hubRoot, 'server', 'dist', 'index.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`找不到本地服务入口：${entry}`);
  }
  const { dataDir, serverCwd, logsDir } = getDataDirs();
  const errLogPath = path.join(logsDir, 'hub.err.log');
  const outLog = fs.openSync(path.join(logsDir, 'hub.out.log'), 'a');
  const errLog = fs.openSync(errLogPath, 'a');
  const runtime = resolveNodeRuntime();
  const proxyInfo = await resolveSystemProxy('https://muse.ai/');
  const env = {
    ...process.env,
    PORT: String(PORT),
    TYNK_DATA_DIR: dataDir,
    TYNK_DESKTOP_BRIDGE_URL: `http://127.0.0.1:${bridgePort}`,
    TYNK_DESKTOP_BRIDGE_TOKEN: BRIDGE_TOKEN,
    NODE_USE_ENV_PROXY: '1',
    NO_PROXY: mergeNoProxy(process.env.NO_PROXY || process.env.no_proxy),
  };
  if (
    proxyInfo.proxyUrl &&
    !env.HTTPS_PROXY &&
    !env.https_proxy &&
    !env.HTTP_PROXY &&
    !env.http_proxy
  ) {
    env.HTTP_PROXY = proxyInfo.proxyUrl;
    env.HTTPS_PROXY = proxyInfo.proxyUrl;
  }
  if (runtime.runAsNode) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }

  hubExitedEarly = null;
  hubChild = spawn(runtime.command, [entry], {
    cwd: serverCwd,
    env,
    stdio: ['ignore', outLog, errLog],
    windowsHide: true,
  });

  hubChild.on('exit', (code, signal) => {
    hubExitedEarly = { code, signal };
    hubChild = null;
  });

  return await waitForHub(25000);
}

function stopLocalHub() {
  if (!hubChild) return;
  try {
    hubChild.kill();
  } catch {
    // ignore
  }
  hubChild = null;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: 'Tynk',
    icon: getAppIcon(),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#fcfcfb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: false,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = input.control || input.meta;
    if (mod && !input.alt && /^[1-5]$/.test(input.key)) {
      event.preventDefault();
      const idx = Number(input.key) - 1;
      void mainWindow.webContents.executeJavaScript(
        `window.dispatchEvent(new CustomEvent('tynk-view', { detail: ${idx} }));`,
      );
      return;
    }
    if ((mod && !input.alt && !input.shift && input.key.toLowerCase() === 'r') || input.key === 'F5') {
      event.preventDefault();
      mainWindow.webContents.reload();
      return;
    }
    if (mod && !input.alt && !input.shift && input.key.toLowerCase() === 'w') {
      event.preventDefault();
      mainWindow.close();
      return;
    }
    if ((mod && input.shift && input.key.toLowerCase() === 'i') || input.key === 'F12') {
      event.preventDefault();
      mainWindow.webContents.toggleDevTools();
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && keepRunningOnClose && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadFile(path.join(__dirname, 'splash.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });
}

function showOrRestoreMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    void mainWindow.loadURL(HUB_URL);
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function setupTray() {
  const icon = getAppIcon();
  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip('Tynk · 多 Agent 协同工作台');
  const rebuildMenu = () => {
    const loginSettings = app.isPackaged ? app.getLoginItemSettings() : { openAtLogin: false };
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '显示 Tynk',
          click: () => showOrRestoreMainWindow(),
        },
        ...(app.isPackaged
          ? [
              {
                label: '开机自动启动',
                type: 'checkbox',
                checked: Boolean(loginSettings.openAtLogin),
                click: (item) => {
                  app.setLoginItemSettings({ openAtLogin: item.checked });
                  rebuildMenu();
                },
              },
            ]
          : []),
        {
          label: '关闭窗口时保留在托盘',
          type: 'checkbox',
          checked: keepRunningOnClose,
          click: (item) => {
            keepRunningOnClose = item.checked;
            rebuildMenu();
          },
        },
        { type: 'separator' },
        {
          label: '重启本地服务',
          click: async () => {
            stopLocalHub();
            await new Promise((r) => setTimeout(r, 600));
            const ok = await startLocalHub().catch(() => false);
            if (ok && mainWindow && !mainWindow.isDestroyed()) {
              void mainWindow.loadURL(HUB_URL);
            }
          },
        },
        {
          label: '打开数据目录',
          click: () => {
            const { dataDir } = getDataDirs();
            void shell.openPath(dataDir);
          },
        },
        { type: 'separator' },
        {
          label: '退出 Tynk',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]),
    );
  };
  rebuildTrayMenu = rebuildMenu;
  rebuildMenu();
  tray.on('double-click', () => showOrRestoreMainWindow());
}

ipcMain.on('tynk:get-version', (event) => {
  event.returnValue = app.getVersion();
});

ipcMain.on('tynk:muse-login-action', (event, msg) => {
  const ctrl = museLoginControllers.get(event.sender.id);
  if (!ctrl || !msg || typeof msg !== 'object') return;
  if (msg.action === 'import') ctrl.triggerImport();
  else if (msg.action === 'save-unverified') ctrl.saveCookieOnly();
});

ipcMain.handle('tynk:muse-login-copy-cookie', async (event) => {
  const ctrl = museLoginControllers.get(event.sender.id);
  if (!ctrl) return { ok: false, error: '登录窗口已关闭' };
  return await ctrl.copyCookie();
});

ipcMain.on('tynk:native-message', (_event, msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.action === 'permission' || msg.action === 'request') {
    const state = Notification.isSupported() ? 'granted' : 'denied';
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.webContents.executeJavaScript(
        `window.dispatchEvent(new CustomEvent('tynk-permission', { detail: { state: ${JSON.stringify(state)} } }));`,
      );
    }
    return;
  }

  if (msg.action === 'status') {
    const connected = Boolean(msg.connected);
    const active = Number(msg.active || 0);
    const attention = Number(msg.attention || 0);
    if (tray) {
      const parts = ['Tynk'];
      if (!connected) parts.push('正在重连');
      else if (attention > 0) parts.push(`待处理 ${attention} 项`);
      else if (active > 0) parts.push(`运行中 ${active} 项`);
      else parts.push('多 Agent 协同工作台');
      tray.setToolTip(parts.join(' · '));
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      // Subtle indeterminate taskbar indicator while agents are running
      mainWindow.setProgressBar(active > 0 ? 2 : -1);
    }
    return;
  }

  if (msg.action === 'notify' && Notification.isSupported()) {
    const n = new Notification({
      title: String(msg.title || 'Tynk'),
      body: String(msg.body || ''),
      icon: getAppIcon(),
    });
    const detail = {
      room: typeof msg.room === 'string' ? msg.room : '',
      id: typeof msg.id === 'string' ? msg.id : '',
      tab: msg.tab === 'progress' ? 'progress' : 'chat',
    };
    n.on('click', () => {
      showOrRestoreMainWindow();
      if (detail.room && mainWindow && !mainWindow.isDestroyed()) {
        void mainWindow.webContents.executeJavaScript(
          `window.dispatchEvent(new CustomEvent('tynk-notice-open', { detail: ${JSON.stringify(detail)} }));`,
        );
      }
    });
    n.show();
    return;
  }

  if (msg.action === 'keepRunning' && typeof msg.enabled === 'boolean') {
    keepRunningOnClose = msg.enabled;
    if (rebuildTrayMenu) rebuildTrayMenu();
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  createWindow();
  setupTray();
  try {
    await startDesktopBridge();
    const ok = await startLocalHub();
    if (ok && mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(HUB_URL);
    } else {
      throw new Error('本地 Hub 服务启动超时，请查看日志目录中的 hub.err.log');
    }
  } catch (err) {
    const { logsDir } = getDataDirs();
    let tail = '';
    try {
      const errPath = path.join(logsDir, 'hub.err.log');
      if (fs.existsSync(errPath)) {
        const lines = fs.readFileSync(errPath, 'utf8').trim().split(/\r?\n/).slice(-12);
        if (lines.length) tail = `\n\n最近错误日志：\n${lines.join('\n')}`;
      }
    } catch {
      // ignore
    }
    dialog.showErrorBox(
      'Tynk 启动失败',
      `${err instanceof Error ? err.message : String(err)}${tail}\n\n日志目录：${logsDir}`,
    );
    isQuitting = true;
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (!keepRunningOnClose) {
    isQuitting = true;
    app.quit();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  stopLocalHub();
  if (bridgeServer) {
    try {
      bridgeServer.close();
    } catch {
      // ignore
    }
  }
});
