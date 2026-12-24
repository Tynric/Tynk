import {exerciseSwarm} from "./test-swarm.mjs"
import {exerciseCommands} from './test-commands.mjs'
import {exerciseThreads} from './test-threads.mjs'
import { chromium } from '../v2/node_modules/playwright-core/index.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
const root = resolve(process.env.TYNK_TEST_BUILD || '.')
const sandbox = mkdtempSync(join(tmpdir(), 'tynk-test-'))
const cwd = join(sandbox, 'server')
mkdirSync(cwd)
mkdirSync(join(sandbox, '.local/bin'), { recursive: true })
writeFileSync(
  join(sandbox, '.local/bin/codex'),
  `#!/bin/sh
case " $* " in
  *review*--uncommitted*) printf '%s' '审查完成' ;;

  *" --sandbox read-only "*) input=$(cat); if echo "$input" | grep -q '单独讨论'; then printf '%s' '侧聊就绪'; exit 0; fi; if echo "$input" | grep -q 'TYnk-Interview'; then printf '%s' '[{"question":"先支持哪个设备？","choices":["桌面端","手机端"]}]'; exit 0; fi; printf '%s' '{"text":"已拆分本机检查","steps":[{"title":"检查状态","criteria":"有证据","preferred":"Muse","risk":"low"}]}' ;;
  *) exit 2 ;;
esac
`,
  { mode: 0o700 },
)
const port = String(23500 + Math.floor(Math.random() * 20000)),
  url = 'http://127.0.0.1:' + port,
  roomId = 'room-main'
let hub, browser, client
async function start() {
  hub = spawn(process.execPath, [join(root, 'server/dist/index.js')], {
    cwd,
    env: {
      PATH: join(sandbox,'.local/bin')+':/usr/bin:/bin',
      PORT: port,
      HOME: sandbox,
      ROUNDTABLE_TOKEN: 'isolated-test-only',
      TYNK_LISTEN: '127.0.0.1',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  for (let n = 0; n < 60; n++) {
    if (hub.exitCode != null) throw Error('test hub failed')
    if ((await fetch(url + '/api/auth/status').catch(() => null))?.ok) return
    await sleep(100)
  }
  throw Error('startup timeout')
}
async function stop() {
  if (hub && hub.exitCode == null) {
    const done = once(hub, 'exit')
    hub.kill()
    await done
  }
}
async function api(path, body) {
  const res = await fetch(url + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  assert.ok(res.ok, JSON.stringify(data).slice(0, 180))
  return data
}
const action = (agentName, op, task, extra = {}) =>
  tool('team_action', { agentName, op, task, roomId, ...extra })
async function tool(name, args) {
  const res = await client.callTool({ name, arguments: args })
  assert.ok(!res.isError, res.content[0].text.slice(0, 120))
  return JSON.parse(res.content[0].text)
}
try {
  await start()
  for (const name of ['Muse', 'Grok'])
    await api('agents', {
      roomId,
      name,
      clientType: name.toLowerCase(),
      skills: [name === 'Muse' ? '交互' : '分析'],
    })
  await api('rooms/room-main/tasks', { title: '检查旧版任务' })
  for (const [type, summary] of [
    ['branch', '梳理首页的交互问题'],
    ['decision', '保留原有导航'],
    ['branch', '分析用户反馈'],
  ])
    await api('rooms/room-main/map/nodes', { type, summary, createdBy: 'Human' })
  client = new Client({ name: 'test-tynk', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp')))
  browser = await chromium.launch({
    executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(5500)
  await page.addInitScript(() => {
    localStorage.setItem('rt_user_prefs',JSON.stringify({language:'zh'}))
    // Legacy interview shortcuts remain available alongside the disk-backed skills library.
    localStorage.setItem('tynk:shortcuts:v1',JSON.stringify({skills:[
      {id:'旧访谈',title:'旧访谈',content:'整理验收指标',questions:'用户是谁？ | 同事 | 客户'}
    ],archived:[],assistantEngine:'codex'}))
  })
  await page.goto(url)
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const listening=tool('check_inbox',{agentName:'Muse',waitSeconds:5})
  await sleep(100)
  await btn('Swarm').click()
  await page.getByPlaceholder(/输入目标和验收/).fill('@Muse 分析登录交互并列出可执行建议')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByText('查看进展', { exact: false }).first().waitFor()
  const get = async (agentName) =>
    (await tool('check_inbox', { roomId, agentName })).teamWork?.[0]?.tasks[0]
  const plan=(await listening).teamWork?.[0]?.tasks[0]
  assert.ok(plan?.received && plan.received>=plan.offeredAt)
  console.log('团队目标等待唤醒',plan.received-plan.offeredAt,'ms')
  assert.equal(plan.kind, 'plan')
  assert.equal((await get('Muse')).id, plan.id)
  const { run } = await action('Muse', 'claim', plan.id)
  await action('Muse', 'submit', plan.id, {
    run,
    text: '已按专长分工',
    steps: [
      {
        title: '提炼改进建议',
        kind: 'work',
        preferred: 'Grok',
        criteria: '给出一条可验证建议',
        risk: 'normal',
      },
    ],
  })
  const task = (await get('Grok')).id
  const r = await action('Grok', 'claim', task)
  await action('Grok', 'progress', task, { run: r.run, text: '已整理反馈' })
  await action('Grok', 'submit', task, { run: r.run, text: '缩短登录路径', evidence: '复现步骤已记录' })
  assert.equal((await get('Muse')).step, 'review')
  const review = await action('Muse', 'claim', task)
  const live=page.getByLabel('实时执行')
  await live.getByText('验收中',{exact:true}).first().waitFor()
  await live.locator('button[aria-expanded]').click()
  await action('Muse','progress',task,{run:review.run,text:'已核对证据'})
  await live.getByText('已核对证据',{exact:true}).waitFor()
  await page.screenshot({path:join(tmpdir(),'tynk21-live.png')})
  const banner=live.getByRole('button',{name:/Muse.*查看进展/})
  await banner.click()
  const activeTask=page.locator('details[open]').filter({hasText:'提炼改进建议'})
  await activeTask.getByText('验收中',{exact:true}).waitFor()
  await activeTask.getByText(/派发到接单/).first().waitFor()
  await activeTask.getByText(/接单到首次反馈/).first().waitFor()
  await page.screenshot({path:join(tmpdir(),'tynk-review-progress.png')})
  await page.getByRole('navigation').getByText('对话',{exact:true}).click()
  await action('Muse', 'submit', task, { run: review.run, text: '符合验收要求', pass: true })
  await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 1 })))
  await page.getByText('检查旧版任务', { exact: true }).first().waitFor()
  await page.getByText('提炼改进建议', { exact: true }).first().click()
  await page.getByText('在地图中定位').click()
  await btn('任务依赖').click()
  await page.getByLabel('搜索依赖').fill('提炼')
  await page.getByLabel('搜索依赖').press('Enter')
  assert.ok(await page.locator('.graph-canvas svg path[marker-end]').count())
  await page.screenshot({path:join(tmpdir(),'tynk21-network.png')})
  await btn('查看任务').click()
  await page.locator('details[open]').getByText('提炼改进建议',{exact:true}).waitFor()
  await page.keyboard.press('Meta+j')
  const center=page.getByRole('dialog',{name:'通知中心'})
  await center.getByRole('button',{name:'需处理',exact:true}).click()
  await center.getByLabel('项目筛选').selectOption(roomId)
  await center.getByText('检查旧版任务',{exact:true}).waitFor()
  await center.getByRole('button',{name:'15 分钟后提醒'}).first().click()
  await center.getByText('检查旧版任务',{exact:true}).waitFor({state:'hidden'})
  await center.getByRole('button',{name:'全部',exact:true}).click()
  await center.getByRole('button',{name:'取消稍后提醒'}).click()
  await center.getByRole('button',{name:'成员效率',exact:true}).click()
  await center.locator('summary').filter({hasText:'Grok'}).click()
  await center.getByText(/首次通过率.*100%/).waitFor()
  await center.getByRole('button',{name:'成果',exact:true}).click()
  await center.getByText('提炼改进建议',{exact:true}).waitFor()
  await page.screenshot({path:join(tmpdir(),'tynk21-inbox.png')})
  await center.getByText('提炼改进建议',{exact:true}).click()
  await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 2 })))
  await page.getByLabel('搜索地图').fill('导航')
  await page.getByLabel('搜索地图').press('Enter')
  await btn('开分支').waitFor()
  await page.getByTitle('放大', { exact: true }).click()
  await page.getByTitle('适应画布').click()
  await page.getByTitle('横向展开（从左到右）').click()
  await page.getByLabel('搜索地图').fill('')
  await btn('定位当前').click()
  await page.screenshot({ path: join(tmpdir(), 'tynk-client-map.png') })
  await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 1 })))
  await page.getByLabel('团队协作模式').selectOption('free')
  await page.getByLabel('筛选任务').fill('提炼')
  await page.getByText('提炼改进建议', { exact: true }).first().waitFor()
  await page.getByLabel('筛选任务').fill('')
  await page.screenshot({ path: join(tmpdir(), 'tynk-client-progress.png') })
  await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 3 })))
  await page.getByRole('button', {name:'关闭资料库'}).click()
  await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 1 })))
  await page.getByRole('button', { name: /成果汇报 ·/ }).click()
  await page
    .getByRole('button', { name: /缩短登录路径/ })
    .first()
    .click()
  await btn('Swarm').waitFor()
  assert.equal((await page.locator('[id^=tynk-msg-]').count()) > 0, true)
  await api('agents', { roomId, name: 'LocalTest', clientType: 'codex' })
  await api('rooms/' + roomId + '/team', { op: 'goal', text: '@LocalTest 检查客户进度' })
  let offered
  for (let i = 0; i < 40; i++) {
    offered = await get('Muse')
    if (offered) break
    await sleep(80)
  }
  assert.equal(offered?.title, '检查状态')
  const claim = await action('Muse', 'claim', offered.id)
  await action('Muse', 'submit', offered.id, {
    run: claim.run,
    text: '核对完成',
    evidence: '模拟凭证',
    pass: true,
  })
  await sleep(500)
  assert.deepEqual(errors, [])
  const state = existsSync(join(sandbox, 'data/state.json'))
    ? JSON.parse(readFileSync(join(sandbox, 'data/state.json'), 'utf8'))
    : await api('snapshot')
  assert.equal(state.teams[0].mode, 'free')
  assert.ok(state.teams[0].tasks.every((t) => t.phase === 'done'))
  assert.equal(state.mapNodes.filter((n) => n.taskId === task).length, 1)
  assert.equal(state.messages.filter((m) => m.content.includes('分析登录交互')).length, 1)
  const tree=await exerciseThreads({roomId,api,page,tool,url})
  await exerciseCommands({roomId,api,page,url,sandbox})
  await exerciseSwarm({page,roomId})
  assert.deepEqual(errors,[])
  await client.close()
  client = null
  await browser.close()
  browser = null
  await stop()
  await start()
  const saved=(await api('snapshot')).rooms
  assert.equal(saved.find(r=>r.id===tree.leaf).thread.parentId,tree.project)
  assert.equal(saved.find(r=>r.id===tree.child).thread.kind,'project')
  assert.ok(saved.find(r=>r.id===tree.project).thread.summary.includes('支持键盘操作'))
  const map = await api('rooms/room-main/map')
  assert.ok(JSON.stringify(map).includes('提炼改进建议'))
  console.log('Tynk 群聊发起、MCP 分工、断点、复核、任务与地图联动、资料夹、重启通过')
} finally {
  await client?.close()
  await browser?.close()
  await stop()
  rmSync(sandbox, { recursive: true, force: true })
}
