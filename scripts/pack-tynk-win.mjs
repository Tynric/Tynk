#!/usr/bin/env node
/**
 * Build a standalone Windows desktop client for Tynk:
 *   - On macOS: builds release/win/Tynk-<ver>-win-x64.zip (with embedded Tynk .ico via resedit)
 *   - On Windows (or with --nsis): builds both Tynk Setup <ver>.exe (NSIS) and Tynk-<ver>-win-x64.zip
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DESKTOP_WIN = join(ROOT, 'desktop-win');
const BUILD_DIR = join(DESKTOP_WIN, 'build');
const HUB_STAGE = join(DESKTOP_WIN, 'hub-stage');
const RELEASE_DIR = join(ROOT, 'release', 'win');
const SOURCE_ICON = join(ROOT, 'desktop', 'icon.png');

const args = new Set(process.argv.slice(2));
const skipBuild = args.has('--skip-build');
const buildNsis = args.has('--nsis') || process.platform === 'win32';
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(cmd, cmdArgs, cwd = ROOT, extraEnv = {}) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`);
  execFileSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
}

/**
 * Pack PNG buffers into a standard Windows multi-resolution .ico (PNG-in-ICO, Vista+).
 */
function buildIcoBuffer(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  for (let i = 0; i < count; i++) {
    const { size, data } = entries[i];
    const base = 6 + i * 16;
    header.writeUInt8(size >= 256 ? 0 : size, base);
    header.writeUInt8(size >= 256 ? 0 : size, base + 1);
    header.writeUInt8(0, base + 2); // color palette
    header.writeUInt8(0, base + 3); // reserved
    header.writeUInt16LE(1, base + 4); // color planes
    header.writeUInt16LE(32, base + 6); // bits per pixel
    header.writeUInt32LE(data.length, base + 8);
    header.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }

  return Buffer.concat([header, ...entries.map((e) => e.data)]);
}

function generateWindowsIcons() {
  if (!existsSync(SOURCE_ICON)) {
    throw new Error(`找不到源图标：${SOURCE_ICON}`);
  }
  mkdirSync(BUILD_DIR, { recursive: true });
  copyFileSync(SOURCE_ICON, join(BUILD_DIR, 'icon.png'));

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const tempDir = mkdtempSync(join(tmpdir(), 'tynk-ico-'));
  try {
    const entries = [];
    if (process.platform === 'darwin') {
      for (const size of sizes) {
        const outPng = join(tempDir, `icon-${size}.png`);
        execFileSync('/usr/bin/sips', ['-z', String(size), String(size), SOURCE_ICON, '--out', outPng], {
          stdio: 'ignore',
        });
        entries.push({ size, data: readFileSync(outPng) });
      }
    } else if (process.platform === 'win32') {
      for (const size of sizes) {
        const outPng = join(tempDir, `icon-${size}.png`);
        const ps = [
          'Add-Type -AssemblyName System.Drawing;',
          `$src = [System.Drawing.Image]::FromFile('${SOURCE_ICON.replace(/'/g, "''")}');`,
          `$bmp = New-Object System.Drawing.Bitmap(${size}, ${size});`,
          '$g = [System.Drawing.Graphics]::FromImage($bmp);',
          '$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
          `$g.DrawImage($src, 0, 0, ${size}, ${size});`,
          `$bmp.Save('${outPng.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png);`,
          '$g.Dispose(); $bmp.Dispose(); $src.Dispose();',
        ].join(' ');
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
          stdio: 'ignore',
        });
        entries.push({ size, data: readFileSync(outPng) });
      }
    } else {
      entries.push({ size: 256, data: readFileSync(SOURCE_ICON) });
    }

    const icoPath = join(BUILD_DIR, 'icon.ico');
    writeFileSync(icoPath, buildIcoBuffer(entries));
    console.log(`已生成多分辨率 Windows 图标：${icoPath} (${entries.length} 种尺寸)`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function stageCleanHub() {
  console.log('\n正在组装干净的后端与前端产物（不包含本机个人数据）...');
  rmSync(HUB_STAGE, { recursive: true, force: true });
  mkdirSync(HUB_STAGE, { recursive: true });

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
    cpSync(src, join(HUB_STAGE, rel), { recursive: true });
  }

  run(
    npmCmd,
    [
      'ci',
      '--workspace=server',
      '--omit=dev',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--prefer-offline',
    ],
    HUB_STAGE,
  );
}

function ensureDesktopDeps() {
  if (!existsSync(join(DESKTOP_WIN, 'node_modules', 'electron-builder'))) {
    run(npmCmd, ['install', '--no-audit', '--no-fund'], DESKTOP_WIN);
  }
}

async function verifyPackagedZipIsolated(zipPath) {
  if (process.platform === 'win32' || !existsSync(zipPath)) return;
  console.log('\n正在独立临时目录中校验压缩包完整性与离线启动（不依赖本机 node_modules）...');
  const tempRoot = mkdtempSync(join(tmpdir(), 'tynk-win-verify-'));
  try {
    execFileSync('/usr/bin/unzip', ['-q', zipPath, 'resources/hub/*', '-d', tempRoot]);
    const hubDir = join(tempRoot, 'resources', 'hub');
    for (const rel of [
      'server/dist/index.js',
      'web/dist/index.html',
      'v2/hub-core/engine.js',
      'node_modules/hono/package.json',
      'node_modules/zod/package.json',
      'node_modules/@modelcontextprotocol/sdk/package.json',
    ]) {
      if (!existsSync(join(hubDir, rel))) {
        throw new Error(`压缩包缺少必需文件：resources/hub/${rel}`);
      }
    }
    for (const secret of ['data', '.env', 'tynk.sqlite', 'muse-cloud.json', 'access-token.txt']) {
      if (existsSync(join(hubDir, secret))) {
        throw new Error(`压缩包混入了敏感文件：resources/hub/${secret}`);
      }
    }

    // Boot server/dist/index.js completely outside the workspace using Electron's bundled Node
    const dataDir = join(tempRoot, 'userdata', 'data');
    const serverCwd = join(tempRoot, 'userdata', 'server');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(serverCwd, { recursive: true });
    const electronBin = join(DESKTOP_WIN, 'node_modules', '.bin', 'electron');
    const port = 14391;
    let stderr = '';
    const child = spawn(electronBin, [join(hubDir, 'server', 'dist', 'index.js')], {
      cwd: serverCwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(port), TYNK_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    try {
      let ok = false;
      for (let i = 0; i < 40; i++) {
        if (child.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (r.ok) {
            const j = await r.json();
            if (j?.ok && j?.storageEngine === 'sqlite') {
              ok = true;
              break;
            }
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!ok) {
        throw new Error(`压缩包内 Hub 独立启动失败：\n${stderr}`);
      }
      console.log('✅ 压缩包离线独立启动验证通过（node_modules 完整、零隐私泄露、SQLite 正常启动）');
    } finally {
      child.kill();
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  if (!skipBuild) {
    run(npmCmd, ['run', 'build'], ROOT);
  }

  generateWindowsIcons();
  stageCleanHub();
  ensureDesktopDeps();

  const scriptName = buildNsis ? 'pack:win-nsis' : 'pack:win-zip';
  run(npmCmd, ['run', scriptName], DESKTOP_WIN);

  // Clean up temporary staging folder after packaging
  rmSync(HUB_STAGE, { recursive: true, force: true });

  if (existsSync(RELEASE_DIR)) {
    const zipFile = readdirSync(RELEASE_DIR).find((f) => f.endsWith('.zip'));
    if (zipFile) {
      await verifyPackagedZipIsolated(join(RELEASE_DIR, zipFile));
    }
    const files = readdirSync(RELEASE_DIR)
      .filter((f) => f.endsWith('.zip') || f.endsWith('.exe'))
      .map((f) => {
        const full = join(RELEASE_DIR, f);
        const mb = (statSync(full).size / (1024 * 1024)).toFixed(1);
        return `  - ${full} (${mb} MB)`;
      });
    console.log('\n✅ Windows 客户端打包完成：');
    for (const line of files) console.log(line);
  }
}

main().catch((err) => {
  console.error('\n❌ Windows 打包失败：', err);
  process.exit(1);
});
