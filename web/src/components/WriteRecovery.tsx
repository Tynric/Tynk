import { useState, useEffect } from 'react'
export function WriteRecovery({ room }: { room: string }) {
  const [id, setId] = useState('')
  const [error, fail] = useState(false)
  const url = '/api/rooms/' + encodeURIComponent(room) + '/write-recovery'
  useEffect(() => {
    let live = true
    const check = async () => {
      try {
        const res = await fetch(url)
        if (!res.ok) return
        const state = await res.json()
        if (live) setId(state.id || '')
      } catch {}
    }
    void check()
    const timer = setInterval(check, 12000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [url])
  if (!id) return null
  return (
    <div className="px-4 py-2 text-xs bg-amber-400/10">
      上次项目写入可能仍在运行，请核对本地进程和文件变化。
      <button
        className="underline"
        onClick={async () => {
          if (!confirm('确认旧进程已停止，并已核对文件改动？恢复后其他 AI 可以写入项目。')) return
          try {
            const res = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id }),
            })
            if (!res.ok) throw Error()
            setId('')
          } catch {
            fail(true)
          }
        }}
      >
        已核对，恢复写入
      </button>
      {error && ' 状态已变化，请刷新后重试'}
    </div>
  )
}
