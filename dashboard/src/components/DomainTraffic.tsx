import { useState } from 'react'
import { api } from '../lib/api'
import { usePoll } from '../lib/auth'
import { ErrorNote } from './ui'

type Bucket = {
  start: string
  requests: number
  averageMs: number | null
  status: Record<string, number>
  bytes: number
  upstreamErrors: number
}

export default function DomainTraffic({ path, domains }: { path: string; domains: Array<{ id: string; host: string }> }) {
  const [hours, setHours] = useState(6)
  const [alias, setAlias] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const [open, setOpen] = useState(false)
  const id = domains.some(d => d.id === alias) ? alias : ''
  const url = path + '/traffic?hours=' + hours + (id ? '&domainId=' + id : '')
  const { data, error } = usePoll(() => api<{ buckets: Bucket[] }>(url), open ? url : null, 60000)
  const rows = data?.buckets ?? []
  const peak = Math.max(1, ...rows.map(b => b.requests))
  const detail = rows[selected ?? rows.length - 1] ?? rows.at(-1)
  const time = (row: Bucket) => new Date(row.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return <details className="border-t border-[var(--color-line)] pt-3 text-xs" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer py-1 font-medium">HTTP traffic</summary>
    {open && <div className="domain-surface mt-3 space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <select aria-label="Traffic hostname" className="max-w-full bg-[var(--color-ink-900)] p-2" value={id}
          onChange={e => { setAlias(e.target.value); setSelected(null) }}>
          <option value="">All service URLs</option>
          {domains.map(d => <option value={d.id} key={d.id}>{d.host}</option>)}
        </select>
        <select aria-label="Traffic range" className="bg-[var(--color-ink-900)] p-2" value={hours}
          onChange={e => { setHours(Number(e.target.value)); setSelected(null) }}>
          {[6, 12, 24].map(n => <option key={n} value={n}>{n} hours</option>)}
        </select>
      </div>
      <ErrorNote error={error} />
      {!error && !detail && <span role="status">Loading traffic…</span>}
      {detail && <>
        <div>Completed requests per hour · local time</div>
        <div className="flex h-20 items-end gap-1 border-b border-[var(--color-line)]">
          {rows.map((b, i) => {
            const label = time(b) + ' · ' + b.requests + ' requests'
            return <button key={b.start} className="flex h-full min-w-0 flex-1 items-end hover:bg-[var(--color-ink-900)]"
              aria-label={label} title={label} aria-pressed={b === detail}
              onMouseEnter={() => setSelected(i)} onFocus={() => setSelected(i)} onClick={() => setSelected(i)}>
              <span className="w-full bg-[var(--color-signal)] motion-safe:transition-opacity" style={{
                height: b.requests ? Math.max(2, b.requests / peak * 100) + '%' : 0, opacity: b === detail ? 1 : 0.55,
              }} />
            </button>
          })}
        </div>
        <div className="flex justify-between"><span>{time(rows[0]!)}</span><span>{time(rows.at(-1)!)}</span></div>
        <div className="font-mono leading-6 text-[var(--color-fg-muted)]" aria-live="polite">
          {time(detail)} · {detail.requests} requests · {detail.upstreamErrors} upstream failures
          {detail.requests > 0 && <div>{detail.averageMs} ms average · {detail.bytes.toLocaleString()} bytes sent · {Object.entries(detail.status).map(([code, count]) => `HTTP ${code} × ${count}`).join(' · ')}</div>}
        </div>
      </>}
    </div>}
  </details>
}
