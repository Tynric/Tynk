#!/usr/bin/env node
/**
 * Verification for isolated Gemini CLI multi-account management:
 *   1. Account creation allocates isolated GEMINI_CLI_HOME profile directories
 *   2. Env builder sets both GEMINI_CLI_HOME and GEMINI_FORCE_FILE_STORAGE=true
 *   3. Live auth detector reads google_accounts.json + encrypted gemini-credentials.json
 *   4. Rename / pause / delete cleans up isolated profile dir without touching other profiles
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-gemini-acc-test-'));
process.env.TYNK_DATA_DIR = tmpDir;

const {
  buildGeminiAccountEnv,
  deleteGeminiAccount,
  getGeminiAccountById,
  getGeminiBinaryPath,
  inspectGeminiProfileAuth,
  listPublicGeminiAccounts,
  updateGeminiAccountStatus,
  upsertGeminiAccount,
} = await import('../server/dist/gemini-accounts.js');

try {
  // 1. Create two isolated accounts
  const acc1 = upsertGeminiAccount({ name: 'Gemini 个人号' });
  const acc2 = upsertGeminiAccount({ name: 'Gemini Pro 会员', model: 'gemini-2.5-pro' });
  assert.notEqual(acc1.id, acc2.id);
  assert.equal(acc1.authenticated, false);
  assert.equal(acc2.authenticated, false);
  assert.equal(acc2.model, 'gemini-2.5-pro');

  const stored1 = getGeminiAccountById(acc1.id);
  const stored2 = getGeminiAccountById(acc2.id);
  assert.ok(stored1 && stored2);
  assert.notEqual(stored1.profileDir, stored2.profileDir);
  assert.equal(fs.existsSync(stored1.profileDir), true);
  assert.equal(fs.existsSync(stored2.profileDir), true);
  console.log('✓ Two isolated profile directories created');

  // 2. Verify env isolation flags
  const env1 = buildGeminiAccountEnv(stored1.profileDir);
  const env2 = buildGeminiAccountEnv(stored2.profileDir);
  assert.equal(env1.GEMINI_CLI_HOME, stored1.profileDir);
  assert.equal(env2.GEMINI_CLI_HOME, stored2.profileDir);
  assert.equal(env1.GEMINI_FORCE_FILE_STORAGE, 'true');
  assert.equal(env2.GEMINI_FORCE_FILE_STORAGE, 'true');
  console.log('✓ GEMINI_CLI_HOME + GEMINI_FORCE_FILE_STORAGE=true verified');

  // 3. Simulate OAuth sign-in in profile 1 only -> must NOT leak to profile 2
  const gDir1 = path.join(stored1.profileDir, '.gemini');
  fs.mkdirSync(gDir1, { recursive: true });
  fs.writeFileSync(path.join(gDir1, 'google_accounts.json'), JSON.stringify({ active: 'alice@gmail.com' }));
  fs.writeFileSync(path.join(gDir1, 'gemini-credentials.json'), '001122:334455:encryptedpayload');

  const auth1 = inspectGeminiProfileAuth(stored1.profileDir);
  const auth2 = inspectGeminiProfileAuth(stored2.profileDir);
  assert.equal(auth1.authenticated, true);
  assert.equal(auth1.email, 'alice@gmail.com');
  assert.equal(auth2.authenticated, false);
  assert.equal(auth2.email, undefined);

  const listed = listPublicGeminiAccounts();
  assert.equal(listed.length, 2);
  assert.equal(listed.find((a) => a.id === acc1.id)?.authenticated, true);
  assert.equal(listed.find((a) => a.id === acc1.id)?.email, 'alice@gmail.com');
  assert.equal(listed.find((a) => a.id === acc2.id)?.authenticated, false);
  console.log('✓ Auth state & email detection strictly isolated per profile');

  // 4. Update & delete cleans up only target profileDir
  const renamed = updateGeminiAccountStatus(acc2.id, { name: 'Google AI Pro', enabled: false });
  assert.equal(renamed?.name, 'Google AI Pro');
  assert.equal(renamed?.enabled, false);

  assert.equal(deleteGeminiAccount(acc1.id), true);
  assert.equal(fs.existsSync(stored1.profileDir), false, 'Deleted profile dir should be removed');
  assert.equal(fs.existsSync(stored2.profileDir), true, 'Other profile dir must stay intact');
  assert.equal(listPublicGeminiAccounts().length, 1);
  console.log('✓ Update and delete lifecycle verified');

  const bin = getGeminiBinaryPath();
  console.log(`✓ Detected local gemini binary: ${bin || '(not installed)'}`);
  console.log('\nALL GEMINI MULTI-ACCOUNT TESTS PASSED');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
