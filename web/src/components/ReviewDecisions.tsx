import { useState } from 'react'
import type { Room } from '../types'
import { useWorkspaceStore } from '../store'
import { teamAction } from './TeamProgress'
import type { Task } from '../../../v2/hub-core/model.js'

const btn = 'rounded-md border border-current/20 px-2 py-1 hover:bg-slate-400/10 disabled:opacity-50'
export function ReviewDecisions({ room, task: t }: { room: Room; task: Task }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [choice, choose] = useState('')
  const declineKey = 'tynk.review.declined.' + t.id + '.' + t.revision
  const [declined, setDeclined] = useState(() => localStorage.getItem(declineKey) === '1')
  const pool = useWorkspaceStore((s) => s.agents)
  const team = room.team!
  const people = team.agents.filter((a) => !a.disabled && a.rights)
  const name = (id?: string) => team.agents.find((a) => a.id === id)?.name
  const owner = t.owner || t.pinned
  const votes = t.reviews.filter((r) => r.version === t.revision && r.pass)
  const missing = (['core', 'high'].includes(t.risk) ? 2 : 1) - votes.length
  const reviewers = people.filter(
    (a) =>
      a.rights.includes('review') &&
      !a.unavailable &&
      a.id !== t.worker &&
      !t.contributors?.includes(a.id) &&
      !votes.some((v) => v.by === a.id || (a.account && v.account === a.account)),
  )
  const known = reviewers.filter((a) => a.account)
  const options = people.filter(
    (a) =>
      a.id !== owner &&
      !a.unavailable &&
      a.rights.includes(t.kind === 'code' ? 'code' : t.kind === 'plan' ? 'plan' : 'discuss'),
  )
  const candidates = pool.filter(
    (a) => a.roomId === '__pool__' && !a.muted && a.permissionLevel !== 'chat_only',
  )
  const act = async (op: string, extra: object = {}) => {
    setBusy(true)
    setError('')
    try {
      await teamAction(room.id, { op, task: t.id, revision: t.revision, ...extra })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const jump = (id: string) => useWorkspaceStore.setState({ chatTarget: { room: room.id, id } })
  const review = t.phase === 'review' && !t.offered
  const transfer =
    owner &&
    !t.run &&
    !t.helpId &&
    !t.question &&
    !t.proposal &&
    (!t.hold || t.hold === 'execute') &&
    ['ready', 'blocked', 'waiting', 'approval'].includes(t.phase)
  const approval = t.phase === 'approval' && !t.proposal && !t.finalGate
  if (!review && !transfer && !approval && !t.source && t.phase !== 'blocked') return null
  return (
    <fieldset
      disabled={busy || room.paused}
      className="rounded-xl border border-current/15 px-3 py-2 text-xs space-y-2"
    >
      <div className="flex flex-wrap gap-2 items-center">
        <b>{t.title}</b>
        {name(owner) && <span>负责人 · {name(owner)}</span>}
        {t.source && (
          <>
            <button className="underline" onClick={() => jump(t.source!.request)}>
              原会审
            </button>
            <button className="underline" onClick={() => jump(t.source!.summary)}>
              汇总
            </button>
          </>
        )}
        {t.lateReply && (
          <button className="underline" onClick={() => jump(t.lateReply!)}>
            有补充复核，请核对
          </button>
        )}
        {t.stop && <span>{t.stop}</span>}
      </div>
      {approval && (
        <div>
          {t.criteria}{' '}
          <button className={btn} onClick={() => act('approve')}>
            批准执行
          </button>
          <button className={btn} onClick={() => act('cancel', { cascade: !!t.source })}>
            取消任务
          </button>
        </div>
      )}
      {transfer && (
        <details>
          <summary className="cursor-pointer">申请换人 · 保留进度</summary>
          <p className="my-2">{t.checkpoint || t.instructions?.at(-1) || t.criteria}</p>
          <select
            className={btn}
            aria-label="接手人"
            value={choice}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">选择已授权成员</option>
            {options.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} · {a.rights.includes('code') ? '可编辑' : '仅讨论和复核'}
              </option>
            ))}
          </select>{' '}
          <button
            className={btn}
            disabled={!choice}
            onClick={() => act('reassign', { member: choice, ref: t.assignment, replacement: owner })}
          >
            批准换人
          </button>
          <button className={btn} onClick={() => choose('')}>
            保留原负责人
          </button>
        </details>
      )}
      {t.phase === 'blocked' && !t.question && (
        <button className={btn} onClick={() => act('retry')}>
          已核对现场，重试
        </button>
      )}
      {review && (
        <>
          <p>还需 {missing} 份独立复核 · 本版修改者不参与计票</p>
          {reviewers.map((a) => (
            <div key={a.id} className="flex gap-2 flex-wrap items-center">
              <b>{a.name}</b>
              <span>{a.modelKey || a.channel}</span>
              {a.account ? (
                <>
                  <span>{a.confirmedAccount ? '用户已确认' : '账号已核验'}</span>
                  {a.confirmedAccount && (
                    <button
                      className={btn}
                      onClick={() => act('identity', { member: a.id, ref: a.connection, waive: true })}
                    >
                      账号已切换
                    </button>
                  )}
                </>
              ) : (
                <select
                  aria-label={a.name + ' 的账号关系'}
                  className={btn}
                  value=""
                  onChange={(e) => {
                    if (e.target.value)
                      void act('identity', {
                        member: a.id,
                        ref: a.connection,
                        replacement: e.target.value === 'new' ? undefined : e.target.value,
                      })
                  }}
                >
                  <option value="">确认账号关系</option>
                  <option value="new">确认是独立账号</option>
                  {people
                    .filter((p) => p.account)
                    .map((p) => (
                      <option value={p.id} key={p.id}>
                        与 {p.name} 共用账号
                      </option>
                    ))}
                </select>
              )}
            </div>
          ))}
          {new Set(known.map((a) => a.account)).size < missing && (
            <div>
              <p>
                {candidates.length
                  ? '待命候选 · ' + candidates.map((a) => a.name).join('、')
                  : '暂无可用待命成员'}
                。加入项目后可查看项目上下文，调用消耗相应账号额度。
              </p>
              <button
                className={btn}
                onClick={() => useWorkspaceStore.getState().setShowConnectModal(true, room.id)}
              >
                选择并批准增员
              </button>
              <button
                className={btn}
                onClick={() => {
                  localStorage.setItem(declineKey, '1')
                  setDeclined(true)
                }}
              >
                {declined ? '暂不增员，继续等待' : '暂不增员'}
              </button>
            </div>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-red-600">
          {error}
        </p>
      )}
    </fieldset>
  )
}
