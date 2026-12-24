import {
  existsSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { generateKeyPairSync, createHash, createPublicKey, sign } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
process.umask(0o077);
const build = Number(process.env.TYNK_BUILD || 25000);
const out = resolve(process.argv[2] || 'release/tynk-' + build);
const base = resolve(process.env.TYNK_TEST_BUILD || '.');
const key = resolve(process.env.TYNK_SIGNING_KEY || join(homedir(), '.config/tynk/release.pem'));
if (!Number.isSafeInteger(build) || build < 1 || existsSync(out))
  throw Error('请指定新的构建号和输出目录');
if (!existsSync(key)) {
  if (process.env.TYNK_SIGNING_KEY) throw Error('指定的签名文件不存在');
  mkdirSync(join(key, '..'), { recursive: true });
  writeFileSync(
    key,
    generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { flag: 'wx', mode: 0o600 },
  );
}
const privateKey = readFileSync(key);
const temp = mkdtempSync(join(tmpdir(), 'tynk-pack-'));
try {
  const target = join(out, 'Tynk'),
    inbox = join(target, 'updates');
  mkdirSync(inbox, { recursive: true });
  for (const file of [
    'package.json',
    'package-lock.json',
    'server/package.json',
    'v2/package.json',
    'server/dist',
    'web/dist',
    'v2/hub-core',
  ]) {
    cpSync(join(file.endsWith('.json') ? '.' : base, file), join(temp, file), { recursive: true });
  }
  execFileSync(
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
    { cwd: temp },
  );
  execFileSync('/bin/bash', ['desktop/build-app.sh', join(temp, 'Tynk.app')]);
  execFileSync('/usr/bin/codesign', ['--sign', '-', join(temp, 'Tynk.app')]);
  execFileSync('/bin/bash', [
    'desktop/build-launcher.sh',
    join(target, 'Tynk.app'),
    join(temp, 'Tynk.app'),
  ]);
  const payload = join(inbox, 'tynk-' + build + '.tgz');
  execFileSync('/usr/bin/tar', ['-czf', payload, '--exclude=.DS_Store', '-C', temp, '.'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const manifest = {
    build,
    sha256: createHash('sha256').update(readFileSync(payload)).digest('hex'),
    arch: process.arch,
  };
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
  writeFileSync(join(inbox, 'release.json'), JSON.stringify({ ...manifest, signature }));
  writeFileSync(
    join(target, 'public.pem'),
    createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }),
  );
  copyFileSync('scripts/tynk-launch.mjs', join(target, 'tynk-launch.mjs'));
  copyFileSync('docs/tynk-delivery.md', join(target, '使用说明.md'));
  writeFileSync(
    join(target, '启动 Tynk.command'),
    '#!/bin/bash\nset -eu\ncd "$(dirname "$0")"\nexport PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"\nexec node tynk-launch.mjs\n',
    { mode: 0o755 },
  );
  execFileSync('/usr/bin/ditto', [
    '-c',
    '-k',
    '--keepParent',
    target,
    join(out, 'Tynk-mac-' + process.arch + '.zip'),
  ]);
  console.log('已生成', out);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
