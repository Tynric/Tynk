const fs = require('node:fs');
const path = require('node:path');

/**
 * Pure-JS PE resource editor hook so macOS builds embed the real Tynk .ico
 * and Windows Explorer metadata into Tynk.exe without requiring Wine.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  // 1. Copy production server node_modules into resources/hub/node_modules.
  // electron-builder ignores node_modules inside extraResources by default,
  // which causes ERR_MODULE_NOT_FOUND on clean Windows machines.
  const srcModules = path.join(__dirname, 'hub-stage', 'node_modules');
  const destModules = path.join(context.appOutDir, 'resources', 'hub', 'node_modules');
  if (!fs.existsSync(srcModules)) {
    throw new Error(`[afterPack] Missing staged server node_modules at ${srcModules}`);
  }
  fs.rmSync(destModules, { recursive: true, force: true });
  fs.cpSync(srcModules, destModules, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      // Skip workspace self-links (@roundtable/server, @roundtable/web) and .bin shims
      const rel = path.relative(srcModules, src).replace(/\\/g, '/');
      if (rel === '@roundtable' || rel.startsWith('@roundtable/')) return false;
      if (rel === '.bin' || rel.startsWith('.bin/')) return false;
      return true;
    },
  });
  const copiedCount = fs.readdirSync(destModules).length;
  console.log(`[afterPack] Bundled ${copiedCount} top-level entries into resources/hub/node_modules`);

  // 2. Embed real multi-resolution Tynk .ico and Windows metadata into Tynk.exe
  const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const icoPath = path.join(__dirname, 'build', 'icon.ico');
  if (!fs.existsSync(exePath) || !fs.existsSync(icoPath)) return;

  const ResEdit = require('resedit');
  const data = fs.readFileSync(exePath);
  const exe = ResEdit.NtExecutable.from(data, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  // Replace icon group #1 with our multi-resolution Tynk .ico
  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    1,
    1033,
    iconFile.icons.map((item) => item.data),
  );

  // Update Windows File Properties metadata
  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const vi = viList[0];
  if (vi) {
    const version = String(context.packager.appInfo.version || '2.5.0');
    const parts = version.split('.').map((n) => Number(n) || 0);
    vi.setFileVersion(parts[0] || 2, parts[1] || 5, parts[2] || 0, 0, 1033);
    vi.setProductVersion(parts[0] || 2, parts[1] || 5, parts[2] || 0, 0, 1033);
    vi.setStringValues(
      { lang: 1033, codepage: 1200 },
      {
        ProductName: 'Tynk',
        FileDescription: 'Tynk · Multi-Agent Collaboration Workspace',
        CompanyName: 'Tynk',
        LegalCopyright: 'Copyright © 2026 Tynk',
        OriginalFilename: 'Tynk.exe',
        InternalName: 'Tynk',
      },
    );
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  const outBuf = Buffer.from(exe.generate());
  fs.writeFileSync(exePath, outBuf);
  console.log(`[afterPack] Embedded Tynk icon & metadata into ${path.basename(exePath)}`);
};
