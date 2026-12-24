import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Activity,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  Clock3,
  FileText,
  Folder,
  GitFork,
  KeyRound,
  Layers3,
  LogOut,
  MessageSquare,
  PanelLeft,
  Pause,
  Play,
  Plus,
  Settings2,
  Users,
  X,
  Workflow,
  ArrowRight,
  ShieldCheck,
  LoaderCircle,
  Radio,
  Download,
} from 'lucide-react'
import type { Agent, Task, Project } from '../src/model'
import './style.css'
const modes = { auto: '自动切换', free: '自由协作', lead: '指定统筹', autonomous: '自主执行' }
const phases = {
  ready: '等待接单',
  waiting: '等待前置',
  running: '执行中',
  review: '待复核',
  approval: '待你批准',
  integrate: '待写回',
  done: '已完成',
  blocked: '需处理',
  cancelled: '已取消',
}
const risks = { low: '低风险', normal: '常规', core: '核心', high: '高风险' }
const rights = {
  discuss: '讨论与分析',
  plan: '拆分与统筹',
  review: '独立复核',
  code: '生成修改',
  sync: '共享资料',
  integrate: '写回工作区',
  paid: '付费调用',
}
const channels = {
  muse: 'Muse · MCP',
  grok: 'Grok · MCP',
  'grok-bot': 'Grok Bot · Webhook',
  mcp: '其他 MCP',
  codex: '本地 Codex',
  cli: '自定义 CLI',
  api: '可选 API',
  demo: '模拟',
}
const byTime = (t: number) =>
  new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
const split = (s: string) => s.split(/[,，\s]+/).filter(Boolean)
function Brand() {
  return (
    <div className="brand">
      <span>
        <Workflow size={22} />
      </span>
      Tynk <small>2.1</small>
    </div>
  )
}
function Avatar({ name }: { name: string }) {
  return <b className={'avatar av' + (name.charCodeAt(0) % 5)}>{name.slice(0, 1).toUpperCase()}</b>
}
function Grants({ values }: { values: string[] }) {
  return (
    <div className="grants">
      {Object.entries(rights).map(([k, v]) => (
        <label key={k}>
          <input type="checkbox" name="rights" value={k} defaultChecked={values.includes(k)} />
          {v}
        </label>
      ))}
    </div>
  )
}
async function api(path: string, body?: object) {
  const r = await fetch(
    '/api/' + path,
    body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
          body: JSON.stringify(body),
        }
      : {},
  )
  const v = await r.json()
  if (!r.ok) throw Error(v.error)
  return v
}
function merge(p: Project, d: any) {
  if (p.version >= d.meta.version) return p
  const next: any = { ...p, ...d.meta }
  for (const k of ['agents', 'tasks', 'runs', 'assets', 'notes'] as const) {
    if (!d[k]) continue
    const rows = new Map<string, unknown>()
    for (const v of [...p[k], ...d[k]]) rows.set(v.id, v)
    next[k] = [...rows.values()]
  }
  return next as Project
}
function App() {
  const [login, setLogin] = useState(false),
    [ready, setReady] = useState(false),
    [projects, setProjects] = useState<Project[]>([]),
    [pid, select] = useState(''),
    [p, set] = useState<Project>(),
    [online, live] = useState(false),
    [err, error] = useState(''),
    [busy, lock] = useState(false)
  const [panel, open] = useState(''),
    [tid, choose] = useState(''),
    [aid, agent] = useState(''),
    [key, issued] = useState(''),
    [text, write] = useState(''),
    [action, setAction] = useState('goal'),
    [tab, view] = useState('对话'),
    [mobile, menu] = useState(false),
    [now, clock] = useState(Date.now())
  const log = useRef<HTMLDivElement>(null)
  const url = 'projects/' + pid
  async function run(job: () => Promise<void>) {
    if (busy) return
    lock(true)
    error('')
    try {
      await job()
    } catch (e) {
      error((e as Error).message)
    } finally {
      lock(false)
    }
  }
  function close() {
    open('')
    issued('')
    error('')
  }
  function switchTo(id: string) {
    if (id !== pid) {
      set(undefined)
      select(id)
      localStorage.setItem('tynk-project', id)
      choose('')
      write('')
      view('对话')
    }
    menu(false)
    close()
  }
  async function load(id?: string) {
    const items: Project[] = await api('projects')
    setLogin(false)
    setProjects(items)
    const last = id || localStorage.getItem('tynk-project')
    switchTo(items.find((x) => x.id === last)?.id || items.at(-1)?.id || '')
  }
  useEffect(() => {
    load()
      .catch(() => setLogin(true))
      .finally(() => setReady(true))
    const timer = setInterval(() => clock(Date.now()), 5000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (!pid) return
    let stream: EventSource,
      stop = false
    async function start() {
      const data = await api('projects/' + pid)
      if (stop) return
      set(data)
      stream = new EventSource('/api/projects/' + pid + '/events?after=' + data.version)
      stream.onopen = () => live(true)
      stream.onerror = () => live(false)
      stream.onmessage = (e) => {
        const d = JSON.parse(e.data)
        if (d.reset) {
          stream.close()
          void start()
        } else set((prev) => (prev?.id === pid ? merge(prev, d) : prev))
      }
    }
    start().catch((e) => error(e.message))
    return () => {
      stop = true
      live(false)
      stream?.close()
    }
  }, [pid])
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [p?.notes.length, tab])
  const create = (data: object) =>
    run(async () => {
      const v = await api('projects', data)
      await load(v.id)
    })
  const act = (cmd: object, after?: () => void) =>
    run(async () => {
      await api(url + '/actions', cmd)
      after?.()
    })
  const warning = err && (
    <button className="toast" onClick={() => error('')}>
      {err} <X size={14} />
    </button>
  )
  if (!ready) return <div className="center">正在连接工作台…</div>
  if (login)
    return (
      <div className="center">
        <form
          className="welcome"
          onSubmit={(e) => {
            e.preventDefault()
            const token = new FormData(e.currentTarget).get('token')
            run(async () => {
              await api('login', { token })
              await load()
            })
          }}
        >
          <Brand />
          <h1>连接协作工作台</h1>
          <p>本机安装可在 v2/.local/admin.key 找到管理密钥。</p>
          <input
            aria-label="管理密钥"
            name="token"
            placeholder="管理密钥"
            autoComplete="current-password"
            type="password"
            required
          />
          <button className="primary" disabled={busy}>
            进入工作台 <ArrowRight size={16} />
          </button>
        </form>
        {warning}
      </div>
    )
  const setup = (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        create({ name: new FormData(e.currentTarget).get('name') })
      }}
    >
      <input placeholder="项目名称" name="name" maxLength={100} required />
      <button className="primary" disabled={busy}>
        创建项目
      </button>
      <button type="button" className="outline" onClick={() => create({ demo: true })} disabled={busy}>
        <Play size={15} />
        体验登录改造演练
      </button>
      <small>演练使用模拟成员，不连接真实服务或修改文件。</small>
    </form>
  )
  if (!p)
    return (
      <div className="center">
        <div className="welcome">
          <Brand />
          <h1>{pid ? '正在载入项目…' : '创建第一个项目'}</h1>
          {!pid && setup}
        </div>
        {warning}
      </div>
    )
  const member = p.agents.find((x) => x.id === aid),
    name = (id?: string) =>
      id === 'admin'
        ? '我'
        : id === 'system'
          ? '系统'
          : p.agents.find((x) => x.id === id)?.name || id || '待匹配'
  const task = p.tasks.find((x) => x.id === tid),
    done = p.tasks.filter((x) => x.phase === 'done').length,
    openTasks = p.tasks.filter((x) => !['done', 'cancelled'].includes(x.phase)),
    count = p.tasks.filter((x) => x.phase !== 'cancelled').length
  const assigned = (a: Agent) => openTasks.find((x) => x.offered === a.id)
  const info = (t: Task) => {
    choose(t.id)
    open('任务详情')
  }
  const picker = (v = '', field = 'member', hint = '自动匹配') => (
    <select name={field} defaultValue={v}>
      <option value="">{hint}</option>
      {p.agents
        .filter((a) => !a.disabled)
        .map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
    </select>
  )
  const config = (form: HTMLFormElement) => {
    const data = new FormData(form),
      v = Object.fromEntries(data) as Record<string, string>
    const grants = data.getAll('rights')
    if (panel === '项目策略')
      return act(
        {
          op: 'policy',
          mode: v.mode,
          member: v.member || 'none',
          rights: grants,
          capacity: Number(v.capacity),
          budget: Number(v.budget),
        },
        close,
      )
    if (panel === '分享资料')
      return act(
        {
          op: 'asset',
          task: v.task || undefined,
          name: v.name,
          text: v.body,
          targets: v.member ? [v.member] : [],
        },
        close,
      )
    if (panel === '直接派工')
      return act(
        {
          op: 'work',
          name: v.name,
          text: v.body,
          steps: [
            {
              title: v.name,
              kind: v.kind,
              criteria: v.body,
              risk: v.risk,
              preferred: v.member || undefined,
              rights: grants,
            },
          ],
        },
        close,
      )
    return act(
      {
        op: member ? 'member' : 'add',
        name: v.name,
        channel: v.channel,
        member: member?.id,
        pass: member ? v.enabled === 'on' : undefined,
        skills: split(v.skills),
        subscriptions: split(v.subscriptions),
        rights: grants,
      },
      close,
    )
  }
  const taskRow = (t: Task) => (
    <button className={'task ' + t.phase} key={t.id} onClick={() => info(t)}>
      <span>
        {t.phase === 'done' ? (
          <CircleCheck />
        ) : t.phase === 'running' ? (
          <LoaderCircle />
        ) : t.phase === 'waiting' ? (
          <Clock3 />
        ) : (
          <Circle />
        )}
      </span>
      <div>
        <strong>{t.title}</strong>
        <small>
          {phases[t.phase]} · {name(t.offered || t.worker || t.preferred)}
          {t.stop ? ' · ' + t.stop : ''}
        </small>
      </div>
      <ChevronRight size={14} />
    </button>
  )
  const status = p.archived ? '历史归档' : p.paused ? '已暂停' : online ? '实时同步' : '重连中'
  const roster = p.agents.map((a) => (
    <button
      className="person"
      key={a.id}
      onClick={() => {
        agent(a.id)
        open('成员设置')
        menu(false)
      }}
    >
      <Avatar name={a.name} />
      <div>
        <strong>
          {a.name}
          {p.lead === a.id ? ' · 统筹' : ''}
        </strong>
        <small>
          {a.disabled
            ? '已停用'
            : assigned(a)?.run
              ? '执行中'
              : a.skills.join(' · ') || channels[a.channel]}
        </small>
      </div>
      <i className={!a.disabled && (a.lastSeen > now - 65000 || p.demo) ? 'on' : ''} />
    </button>
  ))
  const metrics = [
    [
      '邀请 → 查收',
      p.runs.filter((r) => r.received && r.offeredAt).map((r) => r.received! - r.offeredAt!),
    ],
    ['查收 → 接单', p.runs.filter((r) => r.received).map((r) => r.started - r.received!)],
    ['接单 → 首次反馈', p.runs.filter((r) => r.first).map((r) => r.first! - r.started)],
  ] as const
  const goalLabel = (t: Task) => {
    const steps = p.tasks.filter((x) => x.goal === t.id && x.kind !== 'plan')
    if (!steps.length) return phases[t.phase] + ' · ' + name(t.offered || t.worker)
    const complete = steps.filter((x) => x.phase === 'done').length
    return (
      (steps.some((x) => x.phase === 'blocked' || x.phase === 'approval')
        ? '需处理'
        : complete === steps.length
          ? '已交付'
          : steps.some((x) => x.phase === 'cancelled')
            ? '部分取消'
            : '推进中') +
      ' · ' +
      complete +
      ' / ' +
      steps.length
    )
  }
  return (
    <div className="layout">
      {mobile && <div className="shade" onClick={() => menu(false)} />}
      <nav className={mobile ? 'shown' : ''}>
        <Brand />
        <div className="section">
          项目{' '}
          <button title="新建项目" onClick={() => open('新建项目')}>
            <Plus />
          </button>
        </div>
        <div className="projects">
          {projects.map((h) => (
            <button className={h.id === pid ? 'selected' : ''} onClick={() => switchTo(h.id)} key={h.id}>
              <Folder />
              <span>{h.name}</span>
              {h.demo && <small>演练</small>}
            </button>
          ))}
        </div>
        <div className="section">
          协作成员 · {p.agents.length}
          {!p.demo && !p.archived && (
            <button
              title="添加成员"
              onClick={() => {
                agent('')
                open('添加成员')
              }}
            >
              <Plus />
            </button>
          )}
        </div>
        <div className="people">{roster}</div>
        <footer>
          <button onClick={() => open('项目策略')}>
            <Settings2 />
            项目策略
          </button>
          <button
            title="退出"
            onClick={() =>
              run(async () => {
                await api('logout', {})
                location.reload()
              })
            }
          >
            <LogOut />
          </button>
        </footer>
      </nav>
      <main>
        <header>
          <button className="hamb" onClick={() => menu(true)}>
            <PanelLeft />
          </button>
          <h2>{p.name}</h2>
          <small className="sync">
            <i className={online && !p.paused ? 'on' : ''} />
            {status}
          </small>
          <div className="fill" />
          <button onClick={() => open('项目策略')}>
            <GitFork />
            {modes[p.mode]}
            <ChevronDown size={12} />
          </button>
          {!p.archived && (
            <button
              title={p.paused ? '恢复' : '暂停'}
              onClick={() => {
                if (
                  p.paused ||
                  !p.runs.some((r) => !r.ended) ||
                  confirm('暂停会终止当前执行租约，恢复时需要核对并重试。继续？')
                )
                  act({ op: p.paused ? 'resume' : 'pause' })
              }}
            >
              {p.paused ? <Play /> : <Pause />}
            </button>
          )}
        </header>
        <div className="tabs">
          {['对话', '任务', '资料', '动态'].map((s) => (
            <button key={s} className={tab === s ? 'current' : ''} onClick={() => view(s)}>
              {s}
              {s === '任务' && <small>{openTasks.length}</small>}
            </button>
          ))}
          <div className="fill" />
          {p.demo && (
            <button
              className="demo"
              disabled={busy || !openTasks.some((x) => x.offered) || p.paused}
              onClick={() => act({ op: 'rehearse' })}
            >
              <Play />
              推进演练
            </button>
          )}
        </div>
        {tab === '对话' || tab === '动态' ? (
          <div className="log" ref={log}>
            {!p.notes.length && (
              <div className="intro">
                <Layers3 size={35} />
                <h2>准备开始协作</h2>
                <p>添加成员并填写擅长领域，发送目标后，团队会自动分工。</p>
                <button
                  className="outline"
                  onClick={() => {
                    agent('')
                    open('添加成员')
                  }}
                >
                  <Plus />
                  添加成员
                </button>
              </div>
            )}
            {p.notes
              .filter((n) => tab === '动态' || n.type !== 'status')
              .map((n) => {
                const t = p.tasks.find((x) => x.id === n.task)
                return (
                  <article key={n.id} className={n.type}>
                    <Avatar name={name(n.by)} />
                    <div>
                      <strong>{name(n.by)}</strong> <small>{byTime(n.at)}</small>
                      {n.type === 'goal' && <em>项目目标</em>}
                      {n.type === 'decision' && <em>决策</em>}
                      <p>{n.text}</p>
                      {t && n.type === 'goal' && (
                        <button className="link" onClick={() => info(t)}>
                          <Workflow />
                          {goalLabel(t)}
                          <ChevronRight />
                        </button>
                      )}
                    </div>
                  </article>
                )
              })}
          </div>
        ) : (
          <div className="content">
            <div className="row">
              <h3>{tab === '任务' ? '全部任务' : '共享文本'}</h3>
              {!p.archived && !p.demo && (
                <button
                  className="outline"
                  onClick={() => open(tab === '任务' ? '直接派工' : '分享资料')}
                >
                  <Plus />
                  {tab === '任务' ? '直接派工' : '分享资料'}
                </button>
              )}
            </div>
            {tab === '任务'
              ? p.tasks.map(taskRow)
              : p.assets
                  .slice()
                  .reverse()
                  .map((a) => (
                    <details key={a.id}>
                      <summary>
                        {a.name} · v{a.version} ·{' '}
                        {a.targets.length ? a.targets.map(name).join(', ') : '全组'}
                      </summary>
                      <pre>{a.text}</pre>
                    </details>
                  ))}
          </div>
        )}
        {p.archived ? (
          <button className="outline" onClick={() => act({ op: 'activate' })}>
            从归档恢复为暂停项目
          </button>
        ) : (
          <div className="compose">
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (!text.trim()) return
                act({ op: action, text }, () => {
                  write('')
                  view('对话')
                })
              }}
            >
              <textarea
                value={text}
                onChange={(e) => write(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
                maxLength={12000}
                placeholder={
                  action === 'goal'
                    ? '输入团队目标，或 @成员 优先邀请…'
                    : '输入消息，Shift + Enter 换行…'
                }
              />
              <div className="bar">
                <select value={action} aria-label="消息类型" onChange={(e) => setAction(e.target.value)}>
                  <option value="goal">发起目标</option>
                  <option value="ask">提问</option>
                  <option value="chat">讨论</option>
                  <option value="decision">记录决策</option>
                </select>
                <div className="fill" />
                <small>{p.demo ? '固定场景 · 模拟运行' : 'Enter 发送'}</small>
                <button className="primary" disabled={!text.trim() || busy} title="发送">
                  <ArrowUp />
                </button>
              </div>
            </form>
          </div>
        )}
      </main>
      <aside>
        <header>
          <Activity />
          项目进展
        </header>
        <section>
          <div className="row">
            <h3>任务完成度</h3>
            <strong>
              {done} / {count}
            </strong>
          </div>
          <progress value={done} max={count || 1} />
          <p>
            {p.demo
              ? '演练项目 · 不会调用真实成员'
              : openTasks.length
                ? `${openTasks.filter((x) => x.run).length} 项执行中，${openTasks.filter((x) => x.phase === 'blocked' || x.phase === 'approval').length} 项需要处理`
                : '当前没有待办'}
          </p>
        </section>
        <div className="queue">
          <h3>接下来的工作</h3>
          {openTasks.length ? openTasks.map(taskRow) : <p>新目标会显示在这里。</p>}
        </div>
        <section className="pulse">
          <h3>
            <Radio />
            接单链路
          </h3>
          {p.runs.length && !p.demo ? (
            <>
              <small>已接单样本 · P95</small>
              {metrics.map(([label, times]) => {
                const time = times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]
                return (
                  <div key={label} className="row">
                    <span>{label}</span>
                    <small>
                      {time == null
                        ? '—'
                        : (time < 1000 ? time + ' ms' : (time / 1000).toFixed(1) + ' s') +
                          ' · ' +
                          times.length +
                          ' 次'}
                    </small>
                  </div>
                )
              })}
            </>
          ) : (
            <p>暂无真实查收数据</p>
          )}
          {p.runs
            .slice(-3)
            .reverse()
            .map((r) => (
              <div key={r.id} className="row">
                <span>
                  {name(r.member)} ·{' '}
                  {r.step === 'execute' ? '执行' : r.step === 'review' ? '验收' : '写回'}
                </span>
                <small>{r.ended ? (r.reason === 'submitted' ? '已交付' : '已中断') : '进行中'}</small>
              </div>
            ))}
        </section>
      </aside>
      {panel && (
        <div
          className="cover"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) close()
          }}
        >
          <div className="dialog" role="dialog">
            <div className="row">
              <h2>{panel}</h2>
              <button title="关闭" onClick={close}>
                <X />
              </button>
            </div>
            {panel === '新建项目' ? (
              setup
            ) : panel === '任务详情' && task ? (
              <div className="stack">
                <h3>{task.title}</h3>
                <small>
                  {task.coordination ? modes[task.coordination] + ' · ' : ''}
                  {phases[task.phase]} · {risks[task.risk]} · 统筹 {name(task.lead)} · 执行{' '}
                  {name(task.offered || task.worker)}
                </small>
                <p>{task.criteria}</p>
                {task.kind === 'plan' &&
                  p.tasks.filter((x) => x.goal === task.id && x.id !== task.id).map(taskRow)}
                {task.stop && <b>{task.stop}</b>}
                {task.requires.map((k) => (
                  <small key={k}>依赖 · {p.tasks.find((x) => x.id === k)?.title}</small>
                ))}
                {p.runs
                  .filter((r) => r.task === tid)
                  .map((r) => (
                    <div key={r.id}>
                      <small>
                        {byTime(r.started)}　{name(r.member)} · {r.step} · {r.reason || '运行中'}
                      </small>
                      {r.checkpoint && <p>{r.checkpoint}</p>}
                    </div>
                  ))}
                {task.result && <pre>{task.result}</pre>}
                {task.evidence && (
                  <p>
                    验证记录
                    <br />
                    {task.evidence}
                  </p>
                )}
                {task.reviews.map((r, i) => (
                  <p key={i}>
                    {name(r.by)} · v{r.version} {r.pass ? '通过' : '退回'}
                    <br />
                    {r.note}
                  </p>
                ))}
                {!p.archived && openTasks.includes(task) && (
                  <>
                    {task.phase === 'approval' && (
                      <button
                        className="primary"
                        onClick={() => act({ op: 'approve', task: tid }, close)}
                      >
                        批准此步骤
                      </button>
                    )}
                    {task.phase === 'blocked' && (
                      <button className="primary" onClick={() => act({ op: 'retry', task: tid }, close)}>
                        已核对现场，重试
                      </button>
                    )}
                    <form
                      className="row"
                      onSubmit={(e) => {
                        e.preventDefault()
                        const v = new FormData(e.currentTarget)
                        act({ op: v.get('role'), task: tid, member: v.get('member') }, close)
                      }}
                    >
                      {picker(task.lead)}
                      <select name="role">
                        <option value="lead">移交统筹</option>
                        {!task.run && <option value="invite">优先邀请</option>}
                      </select>
                      <button className="outline">确定</button>
                    </form>
                    <details>
                      <summary>任务权限</summary>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault()
                          act(
                            {
                              op: 'scope',
                              task: tid,
                              rights: new FormData(e.currentTarget).getAll('rights'),
                            },
                            close,
                          )
                        }}
                      >
                        <Grants values={task.rights} />
                        <button className="outline">应用权限</button>
                      </form>
                    </details>
                    <button
                      onClick={() => {
                        if (confirm('确认取消这项工作？依赖它的任务将无法自动开始。'))
                          act({ op: 'cancel', task: tid }, close)
                      }}
                    >
                      取消任务
                    </button>
                  </>
                )}
              </div>
            ) : (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault()
                  config(e.currentTarget)
                }}
              >
                {panel === '项目策略' ? (
                  <>
                    <label>
                      协作模式
                      <select name="mode" defaultValue={p.mode}>
                        {Object.entries(modes).map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>项目统筹{picker(p.lead, 'member', '由团队自行组织')}</label>
                    <Grants values={p.rights} />
                    <label>
                      同时执行上限
                      <input
                        type="number"
                        name="capacity"
                        min={1}
                        max={32}
                        required
                        defaultValue={p.capacity ?? 8}
                      />
                    </label>
                    <label>
                      API 预算上限（分）
                      <input type="number" min={0} name="budget" defaultValue={p.budget} />
                    </label>
                    <small>已预留 {p.spent} 分。付费功能还需服务端显式开启。</small>
                    <button
                      type="button"
                      className="outline"
                      onClick={() => {
                        const file = URL.createObjectURL(
                          new Blob([JSON.stringify(p, null, 2)], { type: 'application/json' }),
                        )
                        const a = document.createElement('a')
                        a.href = file
                        a.download = p.id + '.json'
                        a.click()
                        URL.revokeObjectURL(file)
                      }}
                    >
                      <Download />
                      导出项目快照
                    </button>
                  </>
                ) : panel === '分享资料' || panel === '直接派工' ? (
                  <>
                    <input
                      name="name"
                      required
                      placeholder={panel === '分享资料' ? '资料名称' : '任务名称'}
                    />
                    <textarea
                      name="body"
                      required
                      maxLength={panel === '分享资料' ? 12000 : 1200}
                      placeholder={panel === '分享资料' ? '仅粘贴允许同步的文本' : '验收标准'}
                    />
                    {picker('', 'member', panel === '分享资料' ? '所有有权限的成员' : '自动匹配')}
                    {panel === '分享资料' ? (
                      <select name="task">
                        <option value="">项目资料</option>
                        {p.tasks.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.title}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <>
                        <select name="kind">
                          <option value="work">分析和文档</option>
                          <option value="code">本地代码变更</option>
                        </select>
                        <select name="risk" defaultValue="normal">
                          {Object.entries(risks).map(([k, v]) => (
                            <option key={k} value={k}>
                              {v}
                            </option>
                          ))}
                        </select>
                        <Grants values={p.rights} />
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <input
                      placeholder="成员名"
                      name="name"
                      defaultValue={member?.name}
                      required
                      disabled={!!member}
                    />
                    <select name="channel" defaultValue={member?.channel} disabled={!!member}>
                      {Object.entries(channels)
                        .filter(([k]) => (p.demo ? k === 'demo' : k !== 'demo'))
                        .map(([k, v]) => (
                          <option key={k} value={k}>
                            {v}
                          </option>
                        ))}
                    </select>
                    <input
                      name="skills"
                      placeholder="擅长领域，用空格分隔"
                      defaultValue={member?.skills.join(' ')}
                    />
                    <input
                      name="subscriptions"
                      placeholder="订阅关键词"
                      defaultValue={member?.subscriptions.join(' ')}
                    />
                    <Grants values={member?.rights || ['discuss', 'plan', 'review']} />
                    {member && (
                      <>
                        <label>
                          <input type="checkbox" name="enabled" defaultChecked={!member.disabled} />
                          启用成员
                        </label>
                        {!p.demo && member.channel !== 'api' && (
                          <>
                            <small>{member.id}</small>
                            <button
                              type="button"
                              className="outline"
                              onClick={() => {
                                if (confirm('生成新令牌后旧令牌立即失效，继续？'))
                                  run(async () =>
                                    issued((await api(url + '/keys/' + member.id, {})).token),
                                  )
                              }}
                            >
                              <KeyRound />
                              签发或轮换令牌
                            </button>
                            {key && (
                              <>
                                <small>只在这里显示一次，关闭前请安全保存。</small>
                                <pre>
                                  {location.origin}/mcp{'\n'}Bearer {key}
                                </pre>
                              </>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </>
                )}
                <button className="primary" disabled={busy || p.archived}>
                  保存
                </button>
              </form>
            )}
          </div>
        </div>
      )}
      {warning}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
