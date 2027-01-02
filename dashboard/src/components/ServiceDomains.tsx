import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { usePoll } from '../lib/auth'
import { Button, ConfirmDialog, Copyable, ErrorNote, Panel } from './ui'

type Provisioning = {
  state: string
  provider: string | null
  zoneName: string | null
  tlsStatus: string | null
  lastVerifiedAt: string | null
  lastError: string | null
  detectedProvider: string | null
  connectionId: string | null
  ownershipVerified?: boolean
  stages?: Array<{ id: string; label: string; done: boolean; current: boolean }>
}
type Domain = {
  id: string
  host: string
  kind: 'managed_alias' | 'custom'
  source: 'api' | 'manifest' | 'legacy'
  challenge: string | null
  verifiedAt: string | null
  tlsVerifiedAt: string | null
  primary: boolean
  status: string
  provisioning: Provisioning | null
}
type DomainList = { managed: string | null; primary: string | null; target: string; targetAddresses: string[]; domains: Domain[] }
type Check = { ownership: boolean; routing: boolean; tls: boolean; observedA: string[]; observedAAAA: string[]; status: string }
type Detect = { host: string; provider: string; zone: string | null; automatic: boolean; oauthConfigured: boolean; nameservers: string[] }
type Preview = {
  revision: string
  preview: {
    alreadyConfigured: boolean
    conflicts: Array<{ reason: string; existing: Array<{ type: string; name: string; content: string; ttl?: number; proxied?: boolean }> }>
    changes: Array<{ action: string; desired: { type: string; name: string; content: string }; reason: string }>
  }
  zoneId: string
  zoneName: string
}

function wait(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)) }

export default function ServiceDomains({ serviceId, canEdit }: { serviceId: string; canEdit: boolean }) {
  const path = `/services/${serviceId}/domains`
  const { data, error, refetch } = usePoll(() => api<DomainList>(path), path, 5000)
  const [host, setHost] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<unknown>(null)
  const [observed, setObserved] = useState<Record<string, Check>>({})
  const [remove, setRemove] = useState<Domain | null>(null)
  const [removeDns, setRemoveDns] = useState(false)
  const [detected, setDetected] = useState<Detect | null>(null)
  const [preview, setPreview] = useState<Record<string, Preview>>({})
  const [zones, setZones] = useState<Record<string, Array<{ id: string; name: string; accountName: string | null }>>>({})

  useEffect(() => {
    const value = host.trim()
    if (!value.includes('.')) { setDetected(null); return }
    const timer = setTimeout(() => {
      void api<Detect>('/dns/detect', { method: 'POST', body: { host: value } }).then(setDetected).catch(() => setDetected(null))
    }, 400)
    return () => clearTimeout(timer)
  }, [host])

  async function action(id: string, run: () => Promise<unknown>) {
    setBusy(id)
    setActionError(null)
    try { await run(); refetch() } catch (err) { setActionError(err) } finally { setBusy(null) }
  }

  async function connectCloudflare(domain: Domain) {
    const popup = window.open('about:blank', 'fleet-cloudflare-oauth', 'width=520,height=740')
    const started = await api<{ url: string; completionId: string }>('/integrations/cloudflare/authorize', {
      method: 'POST', body: { domainId: domain.id, popup: Boolean(popup) },
    })
    if (!popup) {
      window.location.href = started.url
      return
    }
    popup.location.href = started.url
    const origin = window.location.origin
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => { cleanup(); reject(new Error('Cloudflare authorization timed out')) }, 10 * 60_000)
      function onMessage(event: MessageEvent) {
        if (event.origin !== origin) return
        const payload = event.data as { type?: string; id?: string; ok?: boolean }
        if (payload?.type !== 'fleet-dns-oauth' || payload.id !== started.completionId) return
        cleanup()
        if (payload.ok) resolve()
        else reject(new Error('Cloudflare authorization was cancelled or failed'))
      }
      function cleanup() {
        window.clearTimeout(timer)
        window.removeEventListener('message', onMessage)
      }
      window.addEventListener('message', onMessage)
    })
    for (let i = 0; i < 20; i++) {
      const done = await api<{ pending: boolean; ok?: boolean; connectionId?: string }>(`/integrations/cloudflare/complete/${started.completionId}`)
      if (!done.pending) {
        if (!done.ok) throw new Error('Cloudflare authorization failed')
        break
      }
      await wait(500)
    }
    await previewRecords(domain)
  }

  async function previewRecords(domain: Domain) {
    const next = await api<Preview>(`/domains/${domain.id}/dns/preview`, { method: 'POST', body: {} }).catch(async (err) => {
      const detail = (err as { detail?: { zones?: Array<{ id: string; name: string; accountName: string | null }> } }).detail
      if (detail?.zones) setZones((current) => ({ ...current, [domain.id]: detail.zones! }))
      throw err
    })
    setPreview((current) => ({ ...current, [domain.id]: next }))
  }

  return <Panel title="domains" right={<span className="font-mono text-[10px] text-[var(--color-fg-dim)]">HTTPS · follows this service across nodes</span>}>
    <div className="space-y-5 p-5">
      <div className="font-mono text-[11px] text-[var(--color-fg-muted)]">Primary URL: <span className="text-[var(--color-fg)]">{data?.primary ?? 'loading…'}</span></div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] p-3">
        <div>
          <div className="font-mono text-[10px] uppercase tracking-widest text-[var(--color-fg-dim)]">Permanent Fleet address</div>
          {data?.managed ? <a href={`https://${data.managed}`} target="_blank" rel="noreferrer" className="mt-1 block [overflow-wrap:anywhere] font-mono text-[12px] text-[var(--color-signal)]">{data.managed}</a> : <span className="text-[var(--color-fg-dim)]">Internal service · no public address</span>}
        </div>
        {data?.managed && <Copyable text={`https://${data.managed}`} />}
        {canEdit && data?.managed && data.primary !== data.managed && <Button disabled={busy !== null}
          onClick={() => void action('managed', () => api(`${path}/managed/primary`, { method: 'POST' }))}>Make primary</Button>}
      </div>

      {data?.managed && <>
        <div className="flex flex-wrap gap-2">
          <input aria-label="New domain or Fleet address" value={host} onChange={(event) => setHost(event.target.value)}
            placeholder="app.example.com" className="min-w-0 basis-60 grow rounded border border-[var(--color-line-2)] bg-[var(--color-ink-900)] px-3 py-2 font-mono text-[12px] outline-none focus:border-[var(--color-signal)]" disabled={!canEdit || busy !== null} />
          {canEdit && <Button variant="primary" disabled={!host.trim() || busy !== null} onClick={() => void action('add', async () => {
            const created = await api<{ domain: Domain }>(path, { method: 'POST', body: { host: host.trim() } })
            if (created.domain?.kind === 'custom') await api(`${path}/${created.domain.id}/dns/attach`, { method: 'POST' }).catch(() => undefined)
            setHost('')
            setDetected(null)
          })}>{busy === 'add' ? 'Adding…' : 'Add domain'}</Button>}
        </div>
        {detected && <p className="font-mono text-[10.5px] text-[var(--color-fg-muted)]">
          {detected.provider === 'cloudflare'
            ? `Cloudflare is authoritative for ${detected.zone ?? detected.host}. After you add the domain you can connect Cloudflare and let Fleet write the records.`
            : `DNS provider ${detected.zone ? `for ${detected.zone}` : ''} was not identified. Manual DNS setup stays available.`}
        </p>}
        <p className="font-mono text-[10.5px] text-[var(--color-fg-dim)]">A Fleet name works under this zone. For your own domain, prove ownership with DNS first; the existing address stays live.</p>
        <ErrorNote error={error ?? actionError} />
        <div className="space-y-3">
          {data?.domains.map((domain) => {
            const check = observed[domain.id]
            const status = domain.provisioning?.state ?? check?.status ?? domain.status
            const plan = preview[domain.id]
            return <div key={domain.id} className="rounded border border-[var(--color-line)] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <a href={`https://${domain.host}`} target="_blank" rel="noreferrer" className="[overflow-wrap:anywhere] font-mono text-[12px] text-[var(--color-fg)] hover:text-[var(--color-signal)]">{domain.host}</a>
                    {domain.primary && <span className="rounded border border-[var(--color-signal)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--color-signal)]">PRIMARY</span>}
                  </div>
                  <div className="mt-1 font-mono text-[10px] text-[var(--color-fg-dim)]">{String(status).replaceAll('_', ' ')} · {domain.kind === 'managed_alias' ? 'Fleet address' : domain.provisioning?.provider ?? 'your domain'}</div>
                  {domain.provisioning?.lastError && <div className="mt-1 font-mono text-[10px] text-[var(--color-warn)]">{domain.provisioning.lastError}</div>}
                  {domain.tlsVerifiedAt && <div className="mt-1 font-mono text-[10px] text-[var(--color-fg-dim)]">HTTPS verified {new Date(domain.tlsVerifiedAt).toLocaleString()}</div>}
                  {domain.provisioning?.stages && <ol className="mt-3 space-y-1 font-mono text-[10px]">
                    {domain.provisioning.stages.map((stage) => <li key={stage.id} className={stage.done ? 'text-[var(--color-signal)]' : stage.current ? 'text-[var(--color-warn)]' : 'text-[var(--color-fg-dim)]'}>
                      {stage.done ? 'Done' : stage.current ? 'Now' : 'Waiting'} · {stage.label}
                    </li>)}
                  </ol>}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Copyable text={`https://${domain.host}`} />
                  {canEdit && domain.kind === 'custom' && <Button disabled={busy !== null} onClick={() => void action(domain.id, async () => {
                    const result = await api<Check>(`${path}/${domain.id}/check`, { method: 'POST' })
                    setObserved((current) => ({ ...current, [domain.id]: result }))
                  })}>Check DNS</Button>}
                  {canEdit && !plan && domain.provisioning?.connectionId && domain.provisioning.state === 'AWAITING_CONFIRMATION' && <Button variant="primary" disabled={busy !== null} onClick={() => void action(domain.id, () => previewRecords(domain))}>Review DNS</Button>}
                  {canEdit && !plan && domain.kind === 'custom' && domain.provisioning?.detectedProvider === 'cloudflare' && <Button disabled={busy !== null} onClick={() => void action(`cf-${domain.id}`, () => connectCloudflare(domain))}>{domain.provisioning.connectionId ? 'Reconnect Cloudflare' : 'Connect with Cloudflare'}</Button>}
                  {canEdit && domain.kind === 'custom' && domain.provisioning && domain.provisioning.state !== 'ACTIVE' && domain.provisioning.state !== 'AWAITING_AUTHORIZATION' && <Button disabled={busy !== null} onClick={() => void action(`retry-${domain.id}`, () => api(`/domains/${domain.id}/retry`, { method: 'POST' }))}>Retry Now</Button>}
                  {canEdit && !domain.primary && <Button disabled={busy !== null || (domain.kind === 'custom' && !domain.tlsVerifiedAt)} onClick={() => void action(domain.id, () => api(`${path}/${domain.id}/primary`, { method: 'POST' }))}>Make primary</Button>}
                  {canEdit && domain.source !== 'manifest' && <Button variant="danger" disabled={busy !== null} onClick={() => { setRemoveDns(false); setRemove(domain) }}>Remove</Button>}
                </div>
              </div>
              {zones[domain.id] && <div className="mt-3 flex flex-wrap gap-2">
                {zones[domain.id]!.map((zone) => <Button key={zone.id} disabled={busy !== null} onClick={() => void action(`zone-${domain.id}`, async () => {
                  const next = await api<Preview>(`/domains/${domain.id}/dns/preview`, { method: 'POST', body: { zoneId: zone.id } })
                  setPreview((current) => ({ ...current, [domain.id]: next }))
                })}>{zone.name}{zone.accountName ? ` · ${zone.accountName}` : ''}</Button>)}
              </div>}
              {plan && <div aria-live="polite" className="mt-4 space-y-3 rounded border border-[var(--color-line)] bg-[var(--color-ink-900)] p-3 font-mono text-xs text-[var(--color-fg-muted)]">
                <div className="uppercase text-[var(--color-fg-dim)]">DNS change preview · {plan.zoneName}</div>
                {plan.preview.changes.map((change) => <div key={`${change.desired.type}-${change.desired.name}-${change.desired.content}`} className="[overflow-wrap:anywhere]">
                  <span className="text-[var(--color-signal)]">{change.action === 'conflict' ? 'Replace' : change.action}</span> · {change.desired.type} {change.desired.name} → {change.desired.content}
                </div>)}
                {plan.preview.conflicts.length > 0 && <div className="text-[var(--color-warn)]">Existing records to remove
                  {plan.preview.conflicts.flatMap(change => change.existing).map(record =>
                    <div className="[overflow-wrap:anywhere] font-mono" key={[record.name, record.type, record.content].join(':')}>
                      {record.type} {record.name} → {record.content}
                      {record.ttl != null && <span> · TTL {record.ttl === 1 ? 'Auto' : record.ttl + 's'}</span>}
                      {record.proxied != null && <span> · {record.proxied ? 'Proxied' : 'DNS only'}</span>}
                    </div>)}
                </div>}
                <div className="flex flex-wrap gap-2">
                {canEdit && <Button disabled={busy !== null} onClick={() => void action(domain.id, () => previewRecords(domain))}>Refresh preview</Button>}
                {canEdit && <Button variant="primary" disabled={busy !== null} onClick={() => void action(`apply-${domain.id}`, async () => {
                  await api(`/domains/${domain.id}/dns/configure`, { method: 'POST', body: { revision: plan.revision, confirmReplace: plan.preview.conflicts.length > 0, zoneId: plan.zoneId } })
                  setPreview((current) => { const next = { ...current }; delete next[domain.id]; return next })
                })}>{plan.preview.conflicts.length ? 'Replace records' : 'Write these DNS records'}</Button>}
                </div>
              </div>}
              {domain.kind === 'custom' && <div className="mt-4 grid gap-3 border-t border-[var(--color-line)] pt-3 md:grid-cols-2">
                <div className="font-mono text-[10.5px] text-[var(--color-fg-muted)]"><span className="block uppercase text-[var(--color-fg-dim)]">1 · Prove ownership · TXT</span><span className="mt-1 block [overflow-wrap:anywhere]">_fleet-challenge.{domain.host}</span><Copyable text={`_fleet-challenge.${domain.host}`} /><span className="mt-1 block [overflow-wrap:anywhere]">{domain.challenge}</span>{domain.challenge && <Copyable text={domain.challenge} />}</div>
                <div className="font-mono text-[10.5px] text-[var(--color-fg-muted)]"><span className="block uppercase text-[var(--color-fg-dim)]">2 · Point DNS</span><span className="mt-1 block [overflow-wrap:anywhere]">Subdomain: CNAME {domain.host} → {data.target}</span><Copyable text={data.target} /><span className="mt-1 block [overflow-wrap:anywhere]">Apex: A {data.targetAddresses.join(', ') || 'look up the ingress IP'}</span>{data.targetAddresses.length > 0 && <Copyable text={data.targetAddresses.join(', ')} />}<span className="mt-1 block">DNS-only; proxy off. Remove other A/AAAA records. Direct TLS exposes the ingress IP.</span>{check && !check.routing && <span className="mt-1 block text-[var(--color-warn)]">Current A: {check.observedA.join(', ') || 'not found'} · AAAA: {check.observedAAAA.join(', ') || 'none'}</span>}</div>
              </div>}
            </div>
          })}
          {!data?.domains.length && <p className="font-mono text-[11px] text-[var(--color-fg-dim)]">No additional addresses yet. The permanent Fleet URL is already serving.</p>}
        </div>
      </>}
    </div>
    <ConfirmDialog open={!!remove} title="Remove domain" body={remove ? `Remove ${remove.host}? The permanent Fleet URL remains available.` : ''}
      confirmLabel="Remove domain" busy={busy !== null} onCancel={() => setRemove(null)} onConfirm={() => {
        if (!remove) return
        const selected = remove
        const wipe = removeDns
        setRemove(null)
        void action(selected.id, () => api(`${path}/${selected.id}`, { method: 'DELETE', body: { removeDns: wipe } }))
      }} />
    {remove?.provisioning?.connectionId && <label className="sr-only">Remove DNS records</label>}
    {remove && <div className="px-5 pb-4 font-mono text-[11px] text-[var(--color-fg-muted)]">
      <label className="flex items-center gap-2"><input type="checkbox" checked={removeDns} onChange={(event) => setRemoveDns(event.target.checked)} /> Also delete Fleet-managed DNS records that still match</label>
    </div>}
  </Panel>
}
