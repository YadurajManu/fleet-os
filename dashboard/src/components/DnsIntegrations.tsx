import { useState } from 'react'
import { api } from '../lib/api'
import { usePoll } from '../lib/auth'
import { Button, ErrorNote, Panel } from './ui'

type Connection = {
  id: string
  provider: string
  authKind: string
  accountName: string | null
  status: string
  lastError: string | null
}

export default function DnsIntegrations({ fleetId, canEdit }: { fleetId: string; canEdit: boolean }) {
  const path = `/fleets/${fleetId}/integrations`
  const { data, error, refetch } = usePoll(() => api<{ oauthConfigured: boolean; connections: Connection[] }>(path), path, 15000)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)

  async function run(work: () => Promise<unknown>) {
    setBusy(true)
    setActionError(null)
    try { await work(); refetch() } catch (err) { setActionError(err) } finally { setBusy(false) }
  }

  return <Panel title="dns integrations">
    <div className="space-y-4 p-5">
      <p className="font-mono text-[11px] text-[var(--color-fg-muted)]">
        Connect Cloudflare so Fleet can write the ownership and routing records for a custom domain.
        Disconnecting an account leaves working DNS records in place.
      </p>
      <ErrorNote error={error ?? actionError} />
      {!data?.connections.length && <p className="font-mono text-[11px] text-[var(--color-fg-dim)]">No DNS provider is connected yet.</p>}
      <div className="space-y-2">
        {data?.connections.map((connection) => (
          <div key={connection.id} className="flex flex-wrap items-center justify-between gap-3 rounded border border-[var(--color-line)] p-3">
            <div>
              <div className="font-mono text-[12px] text-[var(--color-fg)]">{connection.provider} · {connection.accountName ?? 'connected account'}</div>
              <div className="mt-1 font-mono text-[10px] text-[var(--color-fg-dim)]">{connection.authKind.replace('_', ' ')} · {connection.status}{connection.lastError ? ` · ${connection.lastError}` : ''}</div>
            </div>
            {canEdit && connection.status === 'connected' && <Button variant="danger" disabled={busy} onClick={() => void run(() => api(`/integrations/${connection.id}`, { method: 'DELETE' }))}>Disconnect</Button>}
          </div>
        ))}
      </div>
      {canEdit && <div className="space-y-2 border-t border-[var(--color-line)] pt-4">
        <div className="font-mono text-[10px] uppercase tracking-widest text-[var(--color-fg-dim)]">API token fallback</div>
        <p className="font-mono text-[10.5px] text-[var(--color-fg-muted)]">Create a Cloudflare token with Zone Read and DNS Edit. Do not use a Global API Key.</p>
        <div className="flex flex-wrap gap-2">
          <input aria-label="Cloudflare API token" type="password" value={token} onChange={(event) => setToken(event.target.value)}
            className="min-w-[220px] flex-1 rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px] outline-none focus:border-[var(--color-signal)]" />
          <Button disabled={!token.trim() || busy} onClick={() => void run(async () => {
            await api('/integrations/cloudflare/token', { method: 'POST', body: { token: token.trim(), fleetId } })
            setToken('')
          })}>Save token</Button>
        </div>
      </div>}
    </div>
  </Panel>
}
