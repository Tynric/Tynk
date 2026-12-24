import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { Binding, Database } from './db.js'
import { command, ensure, findMember, visible, stepSchema } from './model.js'
import { inbox } from './engine.js'
export function makeServer(db: Database, b: Binding) {
  const server = new McpServer({ name: 'tynk-coordinator', version: '2.1.0-rc.1' })
  const bind = {
    roomId: z.string().optional(),
    agentName: z.string().optional(),
    requestId: z.string().max(128).optional(),
  }
  function tool(
    name: string,
    description: string,
    schema: z.ZodRawShape,
    fn: (args: any) => Promise<any>,
  ) {
    server.tool(name, description, { ...bind, ...schema }, async (args: any) => {
      try {
        const state = await db.read(b.project),
          a = findMember(state, b.agent)
        ensure(
          a &&
            !a.disabled &&
            !state.archived &&
            ['mcp', 'muse', 'grok', 'grok-bot'].includes(a.channel),
          '席位停用或通道不匹配',
        )
        ensure(!args.roomId || args.roomId === b.project, '连接未绑定该项目')
        ensure(!args.agentName || args.agentName === a.name, '身份不符')
        const result = await fn(args)
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result ?? { ok: true }) }],
        }
      } catch (err) {
        return {
          isError: true,
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : '请求失败' },
          ],
        }
      }
    })
  }
  const act = (args: any, c: object) => db.act(b.project, command.parse(c), b.agent, args.requestId)
  const info = async () => {
    const p = await db.read(b.project)
    return inbox(p, findMember(p, b.agent)!)
  }
  tool(
    'register_agent',
    '返回已绑定席位。不能通过名称替换其他成员。',
    { name: z.string().optional() },
    async (x) => {
      const p = await db.read(b.project),
        a = findMember(p, b.agent)!
      ensure(!x.name || x.name === a.name, '成员名不符')
      return { roomId: p.id, agent: a, team: (await info()).members }
    },
  )
  const guidance =
    '请沿用任务的材料可见范围，不要在公共发言中复述私有材料。领取当前邀请使用 claim_task。保存 run 参数，进度用 report_progress，提交用 submit_task。plan 必须给出 steps 数组，dependsOn 为从 0 开始的前序序号。review 要传 pass。'
  for (const name of ['check_inbox', 'wait_for_messages']) {
    tool(
      name,
      '检查仍有效的待办，查收不消耗任务。' + guidance,
      {
        timeoutSeconds: z.number().min(0).max(55).optional(),
        waitSeconds: z.number().int().min(0).max(55).optional(),
      },
      async (x) => {
        const box = await db.poll(
          b,
          name === 'check_inbox' ? (x.waitSeconds ?? 0) : (x.timeoutSeconds ?? 40),
        )
        if (!box.hasWork && name === 'check_inbox') return { hasWork: false, paused: box.paused }
        return { ...box, deliveryGuidance: guidance }
      },
    )
  }
  tool('read_messages', '最近的公共消息和决策', {}, info)
  tool('send_message', '发送项目讨论，不会重复创建执行任务', { content: z.string() }, (x) =>
    act(x, { op: 'chat', text: x.content }),
  )
  tool(
    'read_artifact',
    '读取授权的最新共享产物，或列出版本',
    { title: z.string().optional() },
    async (x) => {
      const p = await db.read(b.project)
      const assets = visible(p, findMember(p, b.agent)!)
      return x.title
        ? { artifact: assets.filter((f) => f.name === x.title).at(-1) ?? null }
        : { artifacts: assets.map(({ name, version, id }) => ({ name, version, id })) }
    },
  )
  tool(
    'write_artifact',
    '提交当前任务的授权文本产物',
    {
      taskId: z.string(),
      run: z.string(),
      targets: z.array(z.string()).optional(),
      title: z.string(),
      content: z.string(),
    },
    (x) =>
      act(x, {
        op: 'asset',
        run: x.run,
        targets: x.targets,
        task: x.taskId,
        name: x.title,
        text: x.content,
      }),
  )
  tool('claim_task', '先认领再执行，返回唯一运行编号', { taskId: z.string() }, async (x) => ({
    run: await act(x, { op: 'claim', task: x.taskId }),
  }))
  tool(
    'report_progress',
    '报告有用的进度并续期',
    { taskId: z.string(), run: z.string(), text: z.string() },
    (x) => act(x, { op: 'progress', task: x.taskId, run: x.run, text: x.text }),
  )
  tool(
    'submit_task',
    '提交分工、成果或验收结果。验证码等外部操作先申请人工确认。',
    {
      taskId: z.string(),
      run: z.string(),
      text: z.string(),
      evidence: z.string().optional(),
      pass: z.boolean().optional(),
      steps: z.array(stepSchema).optional(),
    },
    (x) => act(x, { ...x, op: 'submit', task: x.taskId }),
  )
  tool(
    'update_task',
    '兼容旧客户端接单。提交和复核必须附 run。',
    {
      taskId: z.string(),
      run: z.string().optional(),
      status: z.enum(['in_progress', 'review', 'done']),
      result: z.string().optional(),
      reviewNote: z.string().optional(),
    },
    (x) =>
      act(x, {
        task: x.taskId,
        op: x.status === 'in_progress' && !x.run ? 'claim' : 'submit',
        run: x.run,
        text: x.reviewNote ?? x.result,
        pass: x.status === 'done',
      }),
  )
  tool(
    'transfer_lead',
    '移交一项任务的临时统筹',
    { taskId: z.string(), toAgent: z.string() },
    (x) => act(x, { op: 'lead', member: x.toAgent, task: x.taskId }),
  )
  tool('subscribe', '订阅擅长的领域，参与自动匹配', { topics: z.array(z.string()) }, (x) =>
    act(x, { op: 'subscribe', subscriptions: x.topics }),
  )
  tool('list_tasks', '查看可主动认领的工作和自己的邀请', {}, info)
  tool('invite_member', '邀请同伴协作', { taskId: z.string(), name: z.string() }, (x) =>
    act(x, { op: 'invite', task: x.taskId, member: x.name }),
  )
  tool(
    'handoff',
    '保存断点后交给下一位成员，不确定外部动作是否完成时禁止自动重试',
    { taskId: z.string(), run: z.string(), safeToRetry: z.boolean(), reason: z.string() },
    (x) => act(x, { op: 'fail', task: x.taskId, run: x.run, pass: x.safeToRetry, text: x.reason }),
  )
  return server
}
