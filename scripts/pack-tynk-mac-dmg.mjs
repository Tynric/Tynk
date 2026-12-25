#!/usr/bin/env node
/**
 * Build a true standalone, drag-to-/Applications macOS installer (.dmg) for Tynk:
 *   - Compiles native Tynk.app (Cocoa + WKWebView) and Contents/Helpers/muse-login
 *   - Bundles clean server/dist, web/dist, v2/hub-core, and prod server node_modules (zero personal data)
 *   - Embeds Node.js 24 binary into Contents/Resources/node/node (zero external Node dependency)
 *   - Signs (Apple Developer ID + optional notarytool if APPLE_SIGN_IDENTITY is set, else ad-hoc)
 *   - Produces release/mac/Tynk-<version>-mac-<arch>.dmg + SHA256SUMS
 *   - Mounts the DMG in an isolated temp dir with empty PATH to smoke-test zero-dependency boot + security
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (process.platform !== 'darwin') {
  console.error('❌ pack-tynk-mac-dmg.mjs must be run on macOS.');
  process.exit(1);
}

const ROOT = resolve(import.meta.dirname, '..');
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = process.env.TYNK_VERSION || PKG.version || '1.0.0';
const BUILD_NUM = process.env.TYNK_BUILD || '10000';
const ARCH = process.arch;
const RELEASE_DIR = join(ROOT, 'release', 'mac');
const DMG_NAME = `Tynk-${VERSION}-mac-${ARCH}.dmg`;
const DMG_PATH = join(RELEASE_DIR, DMG_NAME);

const args = new Set(process.argv.slice(2));
const skipBuild = args.has('--skip-build');
const skipVerify = args.has('--skip-verify');

function run(cmd, cmdArgs, cwd = ROOT, extraEnv = {}) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`);
  execFileSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
}

function resolveBundledNodeSource() {
  const candidate = process.env.TYNK_NODE_BIN?.trim() || process.execPath;
  if (!existsSync(candidate)) {
    throw new Error(`找不到可用于内嵌的 Node 24 二进制：${candidate}`);
  }
  const major = Number(
    execFileSync(candidate, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8' }).trim(),
  );
  if (!Number.isFinite(major) || major < 24) {
    throw new Error(`内嵌 Node 版本过低（需 >=24，当前 ${major}）：${candidate}`);
  }
  const hasSqlite = execFileSync(
    candidate,
    ['-e', 'const s=require("node:sqlite");console.log(Boolean(s.DatabaseSync && s.backup))'],
    { encoding: 'utf8' },
  ).trim();
  if (hasSqlite !== 'true') {
    throw new Error(`Node 二进制不支持 node:sqlite (DatabaseSync/backup)：${candidate}`);
  }
  return candidate;
}

function stageCleanHub(destHubDir) {
  console.log('\n📦 正在组装纯净后端与前端产物（严格零隐私）...');
  mkdirSync(destHubDir, { recursive: true });
  const items = [
    'package.json',
    'package-lock.json',
    'server/package.json',
    'web/package.json',
    'v2/package.json',
    'server/dist',
    'web/dist',
    'v2/hub-core',
  ];
  for (const rel of items) {
    const src = join(ROOT, rel);
    if (!existsSync(src)) {
      throw new Error(`缺少必需产物：${src}`);
    }
    cpSync(src, join(destHubDir, rel), { recursive: true });
  }

  run(
    'npm',
    [
      'ci',
      '--workspace=server',
      '--omit=dev',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--prefer-offline',
    ],
    destHubDir,
  );

  // Strip workspace symlinks & .bin shims inside staged node_modules
  for (const skip of ['node_modules/@roundtable', 'node_modules/.bin']) {
    rmSync(join(destHubDir, skip), { recursive: true, force: true });
  }

  // Assert zero secret/user data contamination
  for (const forbidden of [
    'data',
    '.env',
    'tynk.sqlite',
    'muse-cloud.json',
    'muse-accounts.json',
    'access-token.txt',
    'providers.json',
  ]) {
    if (existsSync(join(destHubDir, forbidden))) {
      throw new Error(`打包产物混入敏感文件：${forbidden}`);
    }
  }
}

function signBundle(appBundle) {
  const identity = process.env.APPLE_SIGN_IDENTITY?.trim() || '-';
  const isDeveloperId = identity !== '-';
  const signArgs = isDeveloperId
    ? ['--force', '--options', 'runtime', '--timestamp', '--sign', identity]
    : ['--force', '--sign', '-'];

  console.log(`\n🔐 正在签名 Tynk.app (${isDeveloperId ? `Developer ID: ${identity}` : 'ad-hoc 签名'})...`);
  const innerBins = [
    join(appBundle, 'Contents', 'Resources', 'node', 'node'),
    join(appBundle, 'Contents', 'Helpers', 'muse-login'),
    join(appBundle, 'Contents', 'MacOS', 'AIRoundtable'),
  ];
  for (const bin of innerBins) {
    if (existsSync(bin)) {
      execFileSync('/usr/bin/codesign', [...signArgs, bin], { stdio: 'inherit' });
    }
  }
  execFileSync('/usr/bin/codesign', [...signArgs, appBundle], { stdio: 'inherit' });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundle], { stdio: 'inherit' });
}

function createDmg(stageDir, outputDmg) {
  console.log(`\n💿 正在生成标准 macOS 安装包：${outputDmg}`);
  mkdirSync(RELEASE_DIR, { recursive: true });
  rmSync(outputDmg, { force: true });
  execFileSync(
    '/usr/bin/hdiutil',
    [
      'create',
      '-volname',
      `Tynk ${VERSION}`,
      '-srcfolder',
      stageDir,
      '-ov',
      '-format',
      'UDZO',
      '-imagekey',
      'zlib-level=9',
      outputDmg,
    ],
    { stdio: 'inherit' },
  );

  const identity = process.env.APPLE_SIGN_IDENTITY?.trim();
  if (identity && identity !== '-') {
    execFileSync('/usr/bin/codesign', ['--force', '--timestamp', '--sign', identity, outputDmg], {
      stdio: 'inherit',
    });
    const notaryProfile = process.env.APPLE_NOTARY_PROFILE?.trim();
    if (notaryProfile) {
      console.log('\n☁️ 正在提交 Apple 公证 (notarytool)...');
      execFileSync(
        '/usr/bin/xcrun',
        ['notarytool', 'submit', outputDmg, '--keychain-profile', notaryProfile, '--wait'],
        { stdio: 'inherit' },
      );
      execFileSync('/usr/bin/xcrun', ['stapler', 'staple', outputDmg], { stdio: 'inherit' });
    }
  }
}

async function verifyDmgIsolated(dmgPath) {
  console.log('\n🧪 正在隔离环境中挂载 DMG 并执行零外部 Node 冷启动与安全冒烟测试...');
  const tempRoot = mkdtempSync(join(tmpdir(), 'tynk-dmg-verify-'));
  const mountPoint = join(tempRoot, 'mnt');
  mkdirSync(mountPoint, { recursive: true });
  let mounted = false;
  try {
    execFileSync('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mountPoint, dmgPath], {
      stdio: 'ignore',
    });
    mounted = true;

    const appInDmg = join(mountPoint, 'Tynk.app');
    if (!existsSync(appInDmg)) throw new Error('DMG 中缺少 Tynk.app');
    if (!existsSync(join(mountPoint, 'Applications'))) throw new Error('DMG 中缺少 Applications 快捷方式');

    // Copy Tynk.app out to an isolated read-only-like location (never inside repo!)
    const copiedApp = join(tempRoot, 'Tynk.app');
    cpSync(appInDmg, copiedApp, { recursive: true });

    const bundledNode = join(copiedApp, 'Contents', 'Resources', 'node', 'node');
    const hubEntry = join(copiedApp, 'Contents', 'Resources', 'hub', 'server', 'dist', 'index.js');
    const webIndex = join(copiedApp, 'Contents', 'Resources', 'hub', 'web', 'dist', 'index.html');
    const museLogin = join(copiedApp, 'Contents', 'Helpers', 'muse-login');
    for (const p of [bundledNode, hubEntry, webIndex, museLogin]) {
      if (!existsSync(p)) throw new Error(`安装包缺少核心组件：${p}`);
    }

    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', copiedApp], { stdio: 'ignore' });

    const dataDir = join(tempRoot, 'AppSupportData');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const port = 14393;
    let stderr = '';
    const child = spawn(bundledNode, [hubEntry], {
      cwd: join(copiedApp, 'Contents', 'Resources', 'hub', 'server'),
      // Deliberately clear PATH so we prove zero reliance on host Node.js
      env: {
        PATH: '/usr/bin:/bin',
        HOME: tempRoot,
        PORT: String(port),
        TYNK_LISTEN: '127.0.0.1',
        TYNK_DATA_DIR: dataDir,
        TYNK_MUSE_LOGIN_BIN: museLogin,
        TYNK_RELEASE_BUILD: BUILD_NUM,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    try {
      let health = null;
      for (let i = 0; i < 40; i++) {
        if (child.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (r.ok) {
            health = await r.json();
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!health?.ok || health?.storageEngine !== 'sqlite') {
        throw new Error(`DMG 内置 Hub 冷启动失败：\n${stderr}`);
      }
      // Verify security hardening on packaged Hub:
      // 1. Cross-site request to /api/health must be rejected (401)
      const crossSite = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      });
      if (crossSite.status !== 401) {
        throw new Error(`安全校验失败：跨站请求未被拦截 (HTTP ${crossSite.status})`);
      }
      // 2. Malformed percent-encoded URL must return 400 and NOT crash the server
      const badUri = await fetch(`http://127.0.0.1:${port}/%E0%A4%A`);
      if (badUri.status !== 400) {
        throw new Error(`安全校验失败：异常 URI 应返回 400，实际返回 ${badUri.status}`);
      }
      // 3. Static web UI serves cleanly with security headers
      const uiRes = await fetch(`http://127.0.0.1:${port}/`);
      if (!uiRes.ok || uiRes.headers.get('x-frame-options') !== 'DENY') {
        throw new Error('安全校验失败：Web UI 响应或 X-Frame-Options 异常');
      }

      // Graceful shutdown test
      const stopRes = await fetch(`http://127.0.0.1:${port}/api/system/shutdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataDir }),
      });
      if (!stopRes.ok) {
        throw new Error(`优雅停止校验失败：HTTP ${stopRes.status}`);
      }
      console.log('✅ DMG 隔离冷启动、零外部 Node 依赖、Muse 登录组件与安全加固验证全部通过！');
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
    }
  } finally {
    if (mounted) {
      try {
        execFileSync('/usr/bin/hdiutil', ['detach', mountPoint, '-force'], { stdio: 'ignore' });
      } catch {
        // ignore
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  if (!skipBuild) {
    run('npm', ['run', 'build'], ROOT);
  }

  const nodeSrc = resolveBundledNodeSource();
  const tempRoot = mkdtempSync(join(tmpdir(), 'tynk-mac-dmg-'));
  const dmgStage = join(tempRoot, 'dmg-stage');
  const appBundle = join(dmgStage, 'Tynk.app');
  mkdirSync(dmgStage, { recursive: true });

  try {
    // 1. Build native macOS Tynk.app + Contents/Helpers/muse-login
    run('/bin/bash', ['desktop/build-app.sh', appBundle], ROOT, {
      TYNK_VERSION: VERSION,
      TYNK_BUILD: BUILD_NUM,
    });

    // 2. Embed standalone Node 24 binary
    const destNodeDir = join(appBundle, 'Contents', 'Resources', 'node');
    mkdirSync(destNodeDir, { recursive: true });
    const destNode = join(destNodeDir, 'node');
    copyFileSync(nodeSrc, destNode);
    chmodSync(destNode, 0o755);

    // 3. Stage clean Hub payload inside Contents/Resources/hub
    stageCleanHub(join(appBundle, 'Contents', 'Resources', 'hub'));

    // 4. Sign Tynk.app (Developer ID or ad-hoc)
    signBundle(appBundle);

    // 5. Add /Applications drag-install symlink and quick-start note
    symlinkSync('/Applications', join(dmgStage, 'Applications'));
    writeFileSync(
      join(dmgStage, '安装说明.txt'),
      [
        `Tynk ${VERSION} (macOS ${ARCH}) 安装说明`,
        '========================================',
        '',
        '1. 将左侧的 Tynk.app 拖入右侧的 Applications（应用程序）文件夹。',
        '2. 首次打开（若未公证）：在「应用程序」中右键点击 Tynk.app → 选择「打开」→ 在弹窗中点击「仍要打开」。',
        '   （或终端执行：xattr -dr com.apple.quarantine /Applications/Tynk.app）',
        '3. 无需安装 Node.js，打开即用；你的所有数据保存在 ~/Library/Application Support/Tynk/data。',
        '',
      ].join('\n'),
      'utf8',
    );

    // 6. Create compressed DMG + SHA256SUMS
    createDmg(dmgStage, DMG_PATH);
    const sha256 = createHash('sha256').update(readFileSync(DMG_PATH)).digest('hex');
    writeFileSync(join(RELEASE_DIR, 'SHA256SUMS'), `${sha256}  ${DMG_NAME}\n`, 'utf8');

    // 7. Isolated smoke verification
    if (!skipVerify) {
      await verifyDmgIsolated(DMG_PATH);
    }

    const sizeMb = (statSync(DMG_PATH).size / (1024 * 1024)).toFixed(1);
    console.log('\n🎉 macOS 独立安装包构建完成：');
    console.log(`   • 文件：${DMG_PATH} (${sizeMb} MB)`);
    console.log(`   • SHA256：${sha256}`);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n❌ macOS 安装包构建失败：', err);
  process.exit(1);
});
