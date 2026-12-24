// Isolated component test. No running hub, build directory, account or CLI required.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from '../v2/node_modules/playwright-core/index.mjs';
import { exerciseSwarm } from './test-swarm.mjs';
const result = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: 'tsx',
    contents: `
      import {createRoot} from 'react-dom/client';
      import {useWorkspaceStore as store} from './web/src/store';
      import {CompactOverview} from './web/src/components/CompactOverview';
      import './web/src/components/threads.css';
      const room = {id:'room-main',workspacePath:'/mock',name:'Mock',mode:'manual'};
      const agents = ['Ada','Bo','Cal','Chat'].map((name,i)=>({
        name,role:'analysis',id:name,roomId:room.id,status:'online',skills:[],
        clientType:i===3?'api-model':'custom',
      }));
      const branch = {id:'child',name:'Child',thread:{parentId:room.id,kind:'thread'},
        team:{tasks:[{id:'task',title:'Work',kind:'work',phase:'done'}, {kind:'plan',phase:'done'},
          {kind:'work',phase:'cancelled'}],runs:[]}};
      store.setState({rooms:[room,branch],agents,activeStreams:{s:{agentId:'Ada',roomId:room.id}}});
      window.testStore = store;
      function App(){
        const rooms = store(s=>s.rooms);
        return <CompactOverview room={room} rooms={rooms} onCreateBranch={()=>{}}/>;
      }
      createRoot(document.getElementById('app')).render(<App/>);
    `,
  },
  define: { 'process.env.NODE_ENV': '"production"' },
  bundle: true,
  write: false,
  outdir: 'memory',
  jsx: 'automatic',
  loader: { '.png': 'dataurl', '.svg': 'dataurl' },
});
const browser = await chromium.launch({
  executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
});
try {
  const page = await browser.newPage({ viewport: { width: 1250, height: 820 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (e) => {
    console.error(e);
    errors.push(e.message);
  });
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/command')) return route.fulfill({ json: { status: 'Git · mock' } });
    if (path === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}</style><link rel="stylesheet" href="/test.css"><div id="app"></div><script src="/test.js"></script>',
      });
    const file = result.outputFiles.find((f) => f.path.endsWith(path.endsWith('.js') ? '.js' : '.css'));
    if (path.startsWith('/test.'))
      return route.fulfill({
        contentType: path.endsWith('.js') ? 'text/javascript' : 'text/css',
        body: file.text,
      });
    return route.abort();
  });
  await page.goto('http://127.0.0.1/');
  await page.getByText(/1\/1 done/).waitFor();
  assert.equal(await page.locator('.swarm-worker-chip[data-state=working]').count(), 1);
  await page.getByRole('button', { name: 'Launch Swarm', exact: true }).click();
  const d = page.getByRole('dialog');
  await d.getByText(/Chat · Chat only/).waitFor();
  await d.getByPlaceholder(/Describe the overall/).fill('Example');
  await d.getByLabel('Workflow', { exact: true }).selectOption('1');
  await d.getByText(/Local Template/).click();
  const first = d.locator('.swarm-task-card').first();
  const roles = await first.locator('select').evaluateAll((ss) => ss.slice(0, 3).map((s) => s.value));
  assert.equal(new Set(roles).size, 3);
  assert(!roles.includes('Chat'));
  await first.getByLabel('Preferred executor').selectOption(roles[1]);
  assert.equal(await first.getByLabel('Independent reviewer').inputValue(), roles[0]);
  await d.getByLabel('Workflow name').fill('Mock template');
  await d.getByText('Save as template').click();
  await d.getByText('Saved locally').waitFor();
  await d.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Launch Swarm', exact: true }).click();
  await d.getByLabel('Workflow', { exact: true }).selectOption({ label: 'Mock template' });
  await d.getByPlaceholder(/Describe the overall/).fill('New goal');
  await d.getByText(/Local Template/).click();
  assert.equal(await first.getByLabel('Independent reviewer').inputValue(), roles[0]);
  await page.setViewportSize({ width: 390, height: 800 });
  assert(await d.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await d.getByRole('button', { name: 'Close', exact: true }).click();
  await page.setViewportSize({ width: 1250, height: 820 });
  await page.evaluate(() => window.testStore.getState().updatePrefs({ language: 'zh' }));
  await exerciseSwarm({ page, roomId: 'room-main' });
  assert.deepEqual(errors, []);
  console.log('Swarm UI, assignments, template reuse, mobile sizing and zh/en passed.');
} finally {
  await browser.close();
}
