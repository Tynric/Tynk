import { chromium } from 'playwright-core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
const home = mkdtempSync(join(tmpdir(), 'tynk-browser-')),
  token = randomBytes(32).toString('hex'),
  port = String(24000 + Math.floor(Math.random() * 20000)),
  url = 'http://127.0.0.1:' + port
const child = spawn(process.execPath, ['build/main.js'], {
  env: { PATH: process.env.PATH, HOME: home, TYNK_HOME: home, TYNK_ADMIN_KEY: token, PORT: port },
  stdio: 'inherit',
})
let browser
try {
  for (let i = 0; i < 120; i++) {
    if ((await fetch(url + '/health').catch(() => null))?.ok) break
    await delay(150)
  }
  browser = await chromium.launch({
    executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 850 } })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(6000)
  await page.goto(url)
  await page.getByLabel('管理密钥').fill(token)
  await page.getByText('进入工作台').click()
  await page.getByText('体验登录改造演练').click()
  await page.getByText('实时同步').waitFor()
  const step = page.getByText('推进演练')
  for (let i = 0; i < 5; i++) {
    await step.click()
    await delay(100)
  }
  await page.getByText('先确认交互约定，再并行实现和核对。').waitFor()
  await page.screenshot({ path: '/tmp/tynk-desktop.png' })
  const tab = await ctx.newPage()
  await tab.goto(url)
  await tab.getByText('实时同步').waitFor()
  await page.getByLabel('消息类型').selectOption('chat')
  await page.locator('textarea').fill('实时同步验证')
  await page.locator('textarea').press('Enter')
  await tab.getByText('实时同步验证').waitFor({ timeout: 3000 })
  await tab.close()
  await page.setViewportSize({ width: 390, height: 844 })
  await page
    .getByText('任务', { exact: false })
    .filter({ has: page.locator('small') })
    .first()
    .click()
  await page.screenshot({ path: '/tmp/tynk-mobile.png' })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  await page.locator('.hamb').click()
  await page.getByTitle('新建项目').click()
  await page.getByPlaceholder('项目名称').fill('本地项目')
  await page.getByText('创建项目', { exact: true }).click()
  await page.getByRole('button', { name: '添加成员' }).last().click()
  await page.getByPlaceholder('成员名').fill('Muse')
  await page.getByText('保存', { exact: true }).click()
  await page.locator('.hamb').click()
  await page.locator('.person').first().click()
  await page.getByText('签发或轮换令牌').waitFor()
  assert.deepEqual(errors, [])
  console.log('浏览器检查通过')
} finally {
  await browser?.close()
  if (child.exitCode === null) {
    const end = once(child, 'exit')
    child.kill('SIGTERM')
    await end
  }
  rmSync(home, { force: true, recursive: true })
}
