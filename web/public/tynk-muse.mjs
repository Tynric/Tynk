// Tynk Muse quota reporter. Node 20+. This file is private to one member.
import { readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join, delimiter } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
const config = /*TY_NK_CONFIG*/ null;
if (!config) throw Error('请从 Tynk 成员菜单下载该成员的专属上报脚本');
const endpoint = new URL('/api/usage/muse/report', config.origin);
if (endpoint.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))
  throw Error('需要 HTTPS 地址');
const exec = promisify(execFile);
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 1 ? process.argv[i + 1] : undefined;
};
const file = arg('--file');
const manual = process.argv.some((a) => ['--remaining', '--used', '--total'].includes(a));
function extract(data, at) {
  const a = data.allowance ?? data;
  const src = a.balance ?? a;
  const balance = {};
  for (const k of ['remainingTokens', 'totalTokens', 'usedTokens']) {
    if (src[k] === undefined) continue;
    const value = typeof src[k] === 'string' && /^\d+$/.test(src[k]) ? Number(src[k]) : src[k];
    if (!Number.isSafeInteger(value) || value < 0) throw Error();
    balance[k] = value;
  }
  const weekly = src.weeklyUsedPercent ?? a.weekly?.usedPercent;
  if (Number.isFinite(weekly)) balance.weeklyUsedPercent = weekly;
  if (Number.isFinite(src.extraUsedPercent)) balance.extraUsedPercent = src.extraUsedPercent;
  if (typeof src.weeklyResetLabel === 'string' && /^\d{1,2}月\d{1,2}日$/.test(src.weeklyResetLabel))
    balance.weeklyResetLabel = src.weeklyResetLabel;
  for (const k of ['freePlan', 'neverExpires', 'approximate']) if (src[k] === true) balance[k] = true;
  if (
    balance.remainingTokens == null &&
    balance.usedTokens == null &&
    balance.weeklyUsedPercent == null &&
    balance.extraUsedPercent == null
  )
    throw Error();
  return {
    status: 'ok',
    manualSnapshot: manual,
    balance,
    asOfMs: a.asOfMs ?? a.observedAtMs ?? data.asOfMs ?? at,
  };
}
async function read() {
  try {
    if (manual)
      return extract({
        remainingTokens: arg('--remaining'),
        usedTokens: arg('--used'),
        totalTokens: arg('--total'),
      });
    if (file) return extract(JSON.parse(await readFile(file, 'utf8')), Math.floor((await stat(file)).mtimeMs));
    const { stdout } = await exec('muse', ['usage', '--json'], {
      cwd: homedir(),
      timeout: 10000,
      maxBuffer: 131072,
      env: {
        ...process.env,
        MUSE_NO_AUTO_UPDATE: '1',
        NO_COLOR: '1',
        PATH: [join(homedir(), '.local', 'bin'), process.env.PATH].join(delimiter),
      },
    });
    return extract(JSON.parse(stdout));
  } catch (e) {
    if (manual || file) throw Error('请核对 Token 数量，仅接受非负整数。');
    if (/muse login|not logged in/i.test(e.stderr)) return { status: 'login' };
  }
  return { status: 'unavailable' };
}
do {
  const start = Date.now();
  try {
    const data = await read();
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { authorization: 'Bearer ' + config.key, 'content-type': 'application/json' },
      body: JSON.stringify({ ...data, sentAt: Date.now() }),
    });
    if (res.status === 403) {
      console.error('上报权限已失效，请在 Tynk 重新绑定');
      process.exitCode = 1;
      break;
    }
    if (!res.ok) throw Error();
    console.log(
      new Date().toLocaleString(),
      data.status === 'ok'
        ? '已上报 Muse 额度'
        : data.status === 'login'
          ? '请先运行 muse login'
          : '未取得 Token 数，请使用网页扩展或 --file',
    );
  } catch {
    console.error('上报失败，请检查 Token 数、Hub 地址、网络和系统时间');
    if (manual || process.argv.includes('--once')) process.exitCode = 1;
  }
  if (manual || process.argv.includes('--once')) break;
  await wait(Math.max(1000, 120000 - (Date.now() - start)));
} while (true);
