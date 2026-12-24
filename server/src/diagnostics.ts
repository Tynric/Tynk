import { workspaceStore } from './store.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Hono } from 'hono';
import { desktopOnly } from './commands.js';

const run = promisify(execFile);
async function launchAgent() {
  if (process.platform !== 'darwin' || !process.getuid) return 'unsupported';
  try {
    // Only return a status. launchctl output may contain private environment variables.
    const { stdout } = await run(
      '/bin/launchctl',
      ['print', 'gui/' + process.getuid() + '/com.roundtable.mcp-hub'],
      { timeout: 2000 },
    );
    const pid = stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1];
    return !pid ? 'loaded' : Number(pid) === process.pid ? 'current' : 'other';
  } catch {
    return 'undetected';
  }
}

export function registerDiagnostics(app: Hono) {
  app.post('/api/backup', async (c) => {
    if (!desktopOnly(c) || !c.req.header('content-type')?.startsWith('application/json'))
      return c.json({ error: 'local_only' }, 403);
    const body = await c.req.json().catch(() => null);
    if (body?.confirm !== true) return c.json({ error: 'confirmation_required' }, 400);
    try {
      return c.json(await workspaceStore.backupStateAsync());
    } catch {
      return c.json({ error: 'backup_failed' }, 500);
    }
  });

  app.get('/api/diagnostics', async (c) => {
    if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
    c.header('Cache-Control', 'no-store');
    const build = Number(process.env.TYNK_RELEASE_BUILD);
    return c.json({
      launchAgent: await launchAgent(),
      platform: process.platform,
      build: Number.isSafeInteger(build) && build > 0 ? build : null,
      rollback: Boolean(process.env.TYNK_REJECTED_BUILD),
      node: process.version,
      port: Number(process.env.PORT || 4321),
      uptime: Math.floor(process.uptime()),
    });
  });

  // Explicit, local-only handshake. Do not register an agent or invoke any MCP tool.
  app.post('/api/diagnostics/mcp', async (c) => {
    if (!desktopOnly(c) || !c.req.header('content-type')?.startsWith('application/json'))
      return c.json({ error: 'local_only' }, 403);
    const started = performance.now();
    const client = new Client({ name: 'tynk-diagnostics', version: '1' });
    const signal = AbortSignal.timeout(6000);
    try {
      const url = new URL('http://127.0.0.1:' + Number(process.env.PORT || 4321) + '/mcp');
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { redirect: 'error', signal },
      });
      await client.connect(transport, { signal });
      const { tools } = await client.listTools(undefined, { signal });
      const ok = ['register_agent', 'send_message'].every((name) => tools.some((t) => t.name === name));
      return c.json({ ok, count: tools.length, ms: Math.round(performance.now() - started) });
    } catch {
      return c.json({ ok: false, error: signal.aborted ? 'timeout' : 'handshake' }, 503);
    } finally {
      await client.close().catch(() => {});
    }
  });
}
