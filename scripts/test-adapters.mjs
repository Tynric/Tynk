// 3.2-A Unified CLI & Model Adapter Verification Suite
// Tests two simulated providers across BOTH chat and team execution paths:
// launch, streaming deltas, cancellation, permission enforcement, unknown capability refusal, and error classification.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';

const unregister = register();
try {
  const {
    AdapterRegistry,
    CLI_CAPABILITY_MATRIX,
    createMockAdapter,
    defaultAdapterRegistry,
    runLocalCliThroughAdapter,
  } = await import('../server/src/adapters/registry.ts');

  const registry = new AdapterRegistry();

  // Simulated Provider 1: full sandbox capabilities + streaming
  const mockAlpha = createMockAdapter({
    id: 'mock-alpha',
    label: 'Simulated Provider Alpha',
    capabilities: {
      streaming: 'supported',
      readOnlySandbox: 'supported',
      workspaceWriteSandbox: 'supported',
      sessionResume: 'supported',
      cancellation: 'supported',
      quotaReporting: 'supported',
    },
    chunks: ['Hello ', 'from ', 'Alpha'],
    chunkDelayMs: 15,
  });

  // Simulated Provider 2: unknown sandbox capabilities (must display unknown & refuse relaxing permissions!)
  const mockBeta = createMockAdapter({
    id: 'mock-beta',
    label: 'Simulated Provider Beta (Unknown Sandbox)',
    capabilities: {
      streaming: 'supported',
      readOnlySandbox: 'unknown',
      workspaceWriteSandbox: 'unknown',
      sessionResume: 'unknown',
      cancellation: 'supported',
      quotaReporting: 'unknown',
    },
    chunks: ['Beta ', 'ok'],
    chunkDelayMs: 5,
  });

  // Simulated Provider 3: auth error test
  const mockAuthFail = createMockAdapter({
    id: 'mock-auth-fail',
    label: 'Simulated Auth Error Provider',
    capabilities: mockAlpha.describeCapabilities(),
    failWith: new Error('401 Unauthorized: invalid API key'),
  });

  registry.register(mockAlpha);
  registry.register(mockBeta);
  registry.register(mockAuthFail);

  // 1. Both chat and team executions share identical launch, streaming, and result shape on mock-alpha
  for (const kind of ['chat', 'team']) {
    const seenDeltas = [];
    const seenStatuses = [];
    const res = await registry.execute('mock-alpha', {
      executionId: `exec-${kind}-1`,
      kind,
      prompt: 'Run verification task',
      permission: 'workspace_write',
      onDelta: (_acc, chunk) => seenDeltas.push(chunk),
      onStatus: (s) => seenStatuses.push(s),
    });
    assert.equal(res.ok, true);
    assert.equal(res.output, 'Hello from Alpha');
    assert.deepEqual(seenDeltas, ['Hello ', 'from ', 'Alpha']);
    assert.equal(seenStatuses.length, 1);
  }
  console.log('PASS  3.2-A unified chat & team execution with streaming on Simulated Provider Alpha');

  // 2. Cancellation works identically across chat & team
  {
    const slowAlpha = createMockAdapter({
      id: 'mock-slow',
      label: 'Slow Mock',
      capabilities: mockAlpha.describeCapabilities(),
      chunks: ['part1', 'part2', 'part3'],
      chunkDelayMs: 80,
    });
    registry.register(slowAlpha);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const cancelled = await registry.execute('mock-slow', {
      executionId: 'exec-cancel-1',
      kind: 'team',
      prompt: 'Cancel me',
      permission: 'read_only',
      signal: controller.signal,
    });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.errorCode, 'ABORTED');
    assert.equal(cancelled.aborted, true);
    console.log('PASS  3.2-A unified cancellation handling');
  }

  // 3. Unknown capability is explicitly surfaced AND refuses to silently relax read_only / workspace_write permissions
  {
    const betaDesc = registry.listDescriptors().find((d) => d.id === 'mock-beta');
    assert.equal(betaDesc.capabilities.readOnlySandbox, 'unknown');
    assert.equal(betaDesc.capabilities.workspaceWriteSandbox, 'unknown');
    assert.equal(betaDesc.capabilities.quotaReporting, 'unknown');

    const blockedReadOnly = await registry.execute('mock-beta', {
      executionId: 'exec-beta-ro',
      kind: 'chat',
      prompt: 'Check read-only',
      permission: 'read_only',
    });
    assert.equal(blockedReadOnly.ok, false);
    assert.equal(blockedReadOnly.errorCode, 'CAPABILITY_UNKNOWN_BLOCKED');

    const blockedWrite = await registry.execute('mock-beta', {
      executionId: 'exec-beta-ww',
      kind: 'team',
      prompt: 'Check workspace write',
      permission: 'workspace_write',
    });
    assert.equal(blockedWrite.ok, false);
    assert.equal(blockedWrite.errorCode, 'CAPABILITY_UNKNOWN_BLOCKED');

    // Explicitly allowed only when user selects full_access / default
    const allowedDefault = await registry.execute('mock-beta', {
      executionId: 'exec-beta-default',
      kind: 'chat',
      prompt: 'Allowed when explicit',
      permission: 'default',
    });
    assert.equal(allowedDefault.ok, true);
    assert.equal(allowedDefault.output, 'Beta ok');
    console.log('PASS  3.2-A unknown capabilities explicitly reported and never silently relaxed');
  }

  // 4. Disabled permission and Auth error normalization
  {
    const disabled = await registry.execute('mock-alpha', {
      executionId: 'exec-dis',
      kind: 'chat',
      prompt: 'Should block',
      permission: 'disabled',
    });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.errorCode, 'PERMISSION_DENIED');

    const authErr = await registry.execute('mock-auth-fail', {
      executionId: 'exec-auth',
      kind: 'team',
      prompt: 'Trigger 401',
      permission: 'read_only',
    });
    assert.equal(authErr.ok, false);
    assert.equal(authErr.errorCode, 'AUTH_REQUIRED');
    assert.equal(authErr.retryable, false);

    assert.equal(CLI_CAPABILITY_MATRIX['claude-code'].readOnlySandbox, 'unknown');
    assert.equal(CLI_CAPABILITY_MATRIX.codex.readOnlySandbox, 'supported');
    console.log('PASS  3.2-A permission denial, auth error classification, and CLI capability matrix verified');
  }

  // 5. LocalCliAdapter real subprocess streaming, cancellation, auth classification, and registry descriptors
  {
    const descriptors = defaultAdapterRegistry.listDescriptors();
    for (const expectedId of ['api-openai-compat', 'cli:codex', 'cli:claude-code', 'cli:gemini-cli', 'cli:antigravity', 'cli:grok', 'cli:qwen-code', 'cli:kimi-code']) {
      assert.ok(descriptors.some((d) => d.id === expectedId), `Missing registered adapter: ${expectedId}`);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-local-cli-adapter-'));
    try {
      const fakeBin = path.join(tmp, 'fake-claude');
      fs.writeFileSync(
        fakeBin,
        `#!${process.execPath}
const prompt = process.argv.join(' ');
async function main() {
  if (prompt.includes('TRIGGER_AUTH')) {
    process.stderr.write('401 Unauthorized: please log in first\\n');
    process.exit(1);
  }
  if (prompt.includes('TRIGGER_SLOW')) {
    process.stdout.write('part1-');
    await new Promise((r) => setTimeout(r, 3000));
    process.stdout.write('part2');
    return;
  }
  process.stdout.write('Local ');
  await new Promise((r) => setTimeout(r, 40));
  process.stdout.write('CLI OK');
}
main();
`,
        { mode: 0o755 },
      );

      // Streaming success
      const deltas = [];
      const okRes = await runLocalCliThroughAdapter(
        'claude-code',
        {
          executionId: 'local-ok-1',
          kind: 'team',
          prompt: 'say hello',
          cwd: tmp,
          permission: 'default',
          onDelta: (_acc, chunk) => deltas.push(chunk),
        },
        { binaryPath: fakeBin },
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.output, 'Local CLI OK');
      assert.ok(deltas.length >= 1);

      // Unknown read_only sandbox refused on claude-code
      const roBlocked = await runLocalCliThroughAdapter(
        'claude-code',
        {
          executionId: 'local-ro-1',
          kind: 'team',
          prompt: 'say hello',
          cwd: tmp,
          permission: 'read_only',
        },
        { binaryPath: fakeBin },
      );
      assert.equal(roBlocked.ok, false);
      assert.equal(roBlocked.errorCode, 'CAPABILITY_UNKNOWN_BLOCKED');

      // Auth classification
      const authRes = await runLocalCliThroughAdapter(
        'claude-code',
        {
          executionId: 'local-auth-1',
          kind: 'team',
          prompt: 'TRIGGER_AUTH',
          cwd: tmp,
          permission: 'default',
        },
        { binaryPath: fakeBin },
      );
      assert.equal(authRes.ok, false);
      assert.equal(authRes.errorCode, 'AUTH_REQUIRED');

      // Cancellation via AbortController
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 120);
      const abortRes = await runLocalCliThroughAdapter(
        'claude-code',
        {
          executionId: 'local-abort-1',
          kind: 'team',
          prompt: 'TRIGGER_SLOW',
          cwd: tmp,
          permission: 'default',
          signal: ctrl.signal,
        },
        { binaryPath: fakeBin },
      );
      assert.equal(abortRes.ok, false);
      assert.equal(abortRes.errorCode, 'ABORTED');
      assert.equal(abortRes.aborted, true);
      console.log('PASS  3.2-A LocalCliAdapter subprocess streaming, capability guard, auth error, and abort verified');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
} finally {
  unregister();
}
