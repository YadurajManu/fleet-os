import { useEffect, useMemo, useState } from 'react'
import { api, type Node } from '../../../lib/api'
import { type DatabaseView } from '../../../lib/databases'
import { Button, ErrorNote } from '../../../components/ui'
import { highlightYaml, parseEnvImport, renderManifest } from './manifest'
import type { InspectResult, PlanDatabase, PlanService, PreflightIssue, StudioPlan, WizardStep } from './types'

const GROUPS = ['application', 'database', 'authentication', 'payments', 'storage', 'communication', 'integrations', 'custom'] as const
const DRAFT_KEY = 'fleet-os.studio.wizard'

type Props = {
  fleetId: string
  fleetName: string
  installationId: number | null
  inspect: InspectResult
  onBack: () => void
  onDeployed: (serviceId?: string, project?: string) => void
}

function stepsFor(plan: StudioPlan): WizardStep[] {
  const steps: WizardStep[] = ['inspect', 'services']
  if (plan.databases.length) steps.push('databases')
  if (plan.variables.length) steps.push('environment')
  steps.push('review')
  return steps
}

function engineLabel(engine: string) {
  if (engine === 'postgres') return 'PostgreSQL'
  if (engine === 'redis') return 'Redis'
  return engine
}

export default function ConfigWizard({ fleetId, fleetName, installationId, inspect, onBack, onDeployed }: Props) {
  const [plan, setPlan] = useState<StudioPlan>(inspect.plan)
  const [manifest, setManifest] = useState(inspect.manifest)
  const [yamlMode, setYamlMode] = useState(false)
  const [step, setStep] = useState<WizardStep>('inspect')
  const [selected, setSelected] = useState<string | null>(inspect.plan.services[0]?.name ?? inspect.plan.databases[0]?.name ?? null)
  const [nodes, setNodes] = useState<Node[]>([])
  const [databases, setDatabases] = useState<DatabaseView[]>([])
  const [configured, setConfigured] = useState<string[]>([])
  const [issues, setIssues] = useState<PreflightIssue[]>([])
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({})
  const [importPreview, setImportPreview] = useState<Array<{ key: string; empty: boolean; conflict: boolean }>>([])
  const [importText, setImportText] = useState('')
  const steps = useMemo(() => stepsFor(plan), [plan])

  useEffect(() => {
    try {
      const saved = localStorage.getItem(`${DRAFT_KEY}.${fleetId}.${inspect.project}`)
      if (saved) {
        const parsed = JSON.parse(saved) as { plan?: StudioPlan; step?: WizardStep }
        if (parsed.plan?.sha === inspect.plan.sha) {
          setPlan(parsed.plan)
          setManifest(renderManifest(parsed.plan))
          if (parsed.step) setStep(parsed.step)
        }
      }
    } catch { /* ignore broken drafts */ }
  }, [fleetId, inspect.plan.sha, inspect.project])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      localStorage.setItem(`${DRAFT_KEY}.${fleetId}.${inspect.project}`, JSON.stringify({ plan, step }))
      void api(`/fleets/${fleetId}/studio/drafts`, {
        method: 'PUT',
        body: { source: 'github', project: plan.project, payload: { plan, step, sha: plan.sha, repository: inspect.repository } },
      }).catch(() => {})
    }, 400)
    return () => window.clearTimeout(timer)
  }, [fleetId, inspect.project, inspect.repository, plan, step])

  useEffect(() => {
    void Promise.all([
      api<{ nodes: Node[] }>(`/fleets/${fleetId}/nodes`),
      api<{ databases: DatabaseView[] }>(`/fleets/${fleetId}/databases?limit=50`),
      api<{ secrets: Array<{ key: string }> }>(`/fleets/${fleetId}/secrets`),
    ]).then(([nodeResult, dbResult, secretResult]) => {
      setNodes(nodeResult.nodes)
      setDatabases(dbResult.databases)
      setConfigured(secretResult.secrets.map((item) => item.key))
    }).catch(setError)
  }, [fleetId])

  useEffect(() => {
    if (!yamlMode) setManifest(renderManifest(plan))
  }, [plan, yamlMode])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void api<{ ok: boolean; issues: PreflightIssue[] }>(`/fleets/${fleetId}/studio/preflight`, {
        method: 'POST',
        body: {
          plan,
          manifest,
          github: installationId ? { installationId, fullName: inspect.repository.fullName, branch: inspect.repository.branch, sha: inspect.repository.sha } : undefined,
        },
      }).then((result) => setIssues(result.issues)).catch(() => {})
    }, 250)
    return () => window.clearTimeout(timer)
  }, [fleetId, inspect.repository, installationId, manifest, plan])

  const blocking = issues.filter((issue) => issue.severity === 'error')
  const warnings = issues.filter((issue) => issue.severity === 'warning')
  const selectedService = plan.services.find((service) => service.name === selected) ?? null
  const selectedDatabase = plan.databases.find((database) => database.name === selected) ?? null

  function updateService(name: string, patch: Partial<PlanService>) {
    setPlan((current) => ({ ...current, services: current.services.map((service) => service.name === name ? { ...service, ...patch } : service) }))
  }
  function updateDatabase(name: string, patch: Partial<PlanDatabase>) {
    setPlan((current) => ({ ...current, databases: current.databases.map((database) => database.name === name ? { ...database, ...patch } : database) }))
  }

  async function storeSecret(key: string) {
    const value = secretDrafts[key]
    if (!value) return
    setBusy(true); setError(null)
    try {
      await api(`/fleets/${fleetId}/secrets/${encodeURIComponent(key)}`, { method: 'PUT', body: { value } })
      setConfigured((current) => [...new Set([...current, key])])
      setSecretDrafts((current) => ({ ...current, [key]: '' }))
    } catch (err) { setError(err) } finally { setBusy(false) }
  }

  async function applyImport() {
    setBusy(true); setError(null)
    try {
      const lines = importText.split('\n')
      for (const item of importPreview) {
        const line = lines.find((entry) => entry.trim().startsWith(`${item.key}=`))
        const value = line?.slice(line.indexOf('=') + 1) ?? ''
        if (!value) continue
        await api(`/fleets/${fleetId}/secrets/${encodeURIComponent(item.key)}`, { method: 'PUT', body: { value } })
      }
      setConfigured((current) => [...new Set([...current, ...importPreview.map((item) => item.key)])])
      setImportText('')
      setImportPreview([])
    } catch (err) { setError(err) } finally { setBusy(false) }
  }

  async function deploy() {
    setBusy(true); setError(null)
    try {
      const created = await api<{ project: string; services: Array<{ id: string }> }>(`/fleets/${fleetId}/studio/projects`, {
        method: 'POST',
        body: {
          source: 'github',
          project: plan.project,
          manifest,
          plan,
          generatedFiles: inspect.dockerfiles,
          github: installationId ? { installationId, fullName: inspect.repository.fullName, branch: inspect.repository.branch, sha: inspect.repository.sha } : undefined,
          deploy: true,
          confirmProduction: confirm,
        },
      })
      localStorage.removeItem(`${DRAFT_KEY}.${fleetId}.${inspect.project}`)
      onDeployed(created.services[0]?.id, created.project)
    } catch (err) { setError(err) } finally { setBusy(false) }
  }

  const stepIndex = steps.indexOf(step)

  return (
    <div className="studio-wizard">
      <div className="studio-wizard-head">
        <button className="studio-back" onClick={onBack}>← repository</button>
        <div>
          <p className="mono-label">Deployment Studio</p>
          <h1>{plan.project}</h1>
          <p>{inspect.repository.fullName} · {inspect.repository.branch} · {inspect.repository.sha.slice(0, 7)}</p>
        </div>
      </div>
      <ol className="studio-steps" aria-label="Configuration steps">
        {steps.map((item, index) => (
          <li key={item}>
            <button className={item === step ? 'is-active' : index < stepIndex ? 'is-done' : ''} onClick={() => setStep(item)}>
              <span>{index + 1}</span>{item}
            </button>
          </li>
        ))}
      </ol>
      <ErrorNote error={error} />
      <div className="studio-wizard-grid">
        <div className="studio-wizard-main studio-step-enter" key={step}>
          {step === 'inspect' && (
            <section className="studio-card">
              <h2>Inspection</h2>
              <p>Fleet inspected commit <strong>{inspect.repository.sha}</strong> and kept existing Dockerfiles where they already exist.</p>
              <div className="studio-metrics">
                <div><span>Confidence</span><strong>{inspect.confidence}</strong></div>
                <div><span>Services</span><strong>{plan.services.length}</strong></div>
                <div><span>Databases</span><strong>{plan.databases.length}</strong></div>
                <div><span>Manifest</span><strong>{inspect.hasManifest ? 'existing' : 'generated'}</strong></div>
              </div>
              {plan.services.map((service) => (
                <article key={service.name} className="studio-detect">
                  <header><strong>{service.displayName}</strong><span>{service.label}</span></header>
                  <p>{service.dir} · port {service.port} · health {service.healthPath ?? 'not assumed'}</p>
                  <ul>{service.evidence.map((item) => <li key={item}>{item}</li>)}</ul>
                </article>
              ))}
              {inspect.notes.map((note) => <p key={note} className="studio-note">{note}</p>)}
            </section>
          )}

          {step === 'services' && (
            <section className="studio-card">
              <h2>Services and topology</h2>
              <div className="studio-topology" role="list">
                {plan.services.map((service) => (
                  <button key={service.name} role="listitem" className={selected === service.name ? 'is-selected' : ''} onClick={() => setSelected(service.name)}>
                    <strong>{service.displayName}</strong>
                    <span>{service.label} · {service.port}</span>
                  </button>
                ))}
                {plan.databases.map((database) => (
                  <button key={database.name} role="listitem" className={`is-db ${selected === database.name ? 'is-selected' : ''}`} onClick={() => { setSelected(database.name); setStep('databases') }}>
                    <strong>{engineLabel(database.engine)}</strong>
                    <span>{database.node ? `pinned to ${database.node}` : 'placement needed'}</span>
                  </button>
                ))}
              </div>
              {selectedService && (
                <div className="studio-sideform">
                  <h3>{selectedService.displayName}</h3>
                  <label>Container port<input type="number" value={selectedService.port} onChange={(event) => updateService(selectedService.name, { port: Number(event.target.value) })} /></label>
                  <label>Build context<input value={selectedService.buildContext} onChange={(event) => updateService(selectedService.name, { buildContext: event.target.value })} /></label>
                  <label>Dockerfile<input value={selectedService.dockerfilePath} onChange={(event) => updateService(selectedService.name, { dockerfilePath: event.target.value })} /></label>
                  <label>CPU<input type="number" step="0.1" value={selectedService.cpu} onChange={(event) => updateService(selectedService.name, { cpu: Number(event.target.value) })} /></label>
                  <label>Memory MiB<input type="number" value={selectedService.ramMb} onChange={(event) => updateService(selectedService.name, { ramMb: Number(event.target.value) })} /></label>
                  <label>Health path<input value={selectedService.healthPath ?? ''} placeholder="Leave empty unless a route returns 2xx" onChange={(event) => updateService(selectedService.name, { healthPath: event.target.value || null })} /></label>
                  <details>
                    <summary>Advanced runtime</summary>
                    <label>Replicas<input type="number" value={selectedService.replicas} onChange={(event) => updateService(selectedService.name, { replicas: Number(event.target.value) })} /></label>
                    <label>Dockerfile target<input value={selectedService.dockerfileTarget} onChange={(event) => updateService(selectedService.name, { dockerfileTarget: event.target.value })} /></label>
                    <label>Health timeout<input value={selectedService.healthTimeout} onChange={(event) => updateService(selectedService.name, { healthTimeout: event.target.value })} /></label>
                  </details>
                </div>
              )}
            </section>
          )}

          {step === 'databases' && (
            <section className="studio-card">
              <h2>Database dependencies</h2>
              <p>Stateful databases stay on the machine that holds their data. Choose a real node; Fleet will not invent one.</p>
              {plan.databases.map((database) => {
                const advice = inspect.placement?.find((item) => item.database === database.name)
                return (
                  <article key={database.name} className="studio-db">
                    <header>
                      <div>
                        <strong>{engineLabel(database.engine)}</strong>
                        <span> · {database.name} · {database.because}</span>
                      </div>
                      <em>{database.mode === 'create' && database.node ? 'ready' : database.mode === 'create' ? 'needs placement' : database.mode}</em>
                    </header>
                    <div className="studio-choice">
                      {(['create', 'existing', 'external', 'skip'] as const).map((mode) => (
                        <button key={mode} className={database.mode === mode ? 'is-selected' : ''} onClick={() => updateDatabase(database.name, { mode })}>{mode}</button>
                      ))}
                    </div>
                    {database.mode === 'create' && (
                      <>
                        <p className="studio-note">{advice?.recommendedNode ? `Recommended node: ${advice.recommendedNode}` : advice?.summary ?? 'No eligible node is available yet.'}</p>
                        <div className="studio-nodes">
                          {(advice?.candidates.length ? advice.candidates : nodes.map((node) => ({ nodeId: node.id, nodeName: node.name, freeRamMb: Math.max(0, node.ramMb - (node.telemetry?.ramUsedMb ?? 0)), freeDiskMb: node.diskMb, reason: node.live ? 'online' : 'offline', score: 0 }))).map((candidate) => (
                            <button key={candidate.nodeId} className={database.node === candidate.nodeName ? 'is-selected' : ''} onClick={() => updateDatabase(database.name, { node: candidate.nodeName })}>
                              <strong>{candidate.nodeName}</strong>
                              <span>{Math.round(candidate.freeRamMb)} MB RAM · {candidate.freeDiskMb ?? '—'} MB disk</span>
                              <span>{candidate.reason}</span>
                            </button>
                          ))}
                        </div>
                        {advice?.rejected.map((item) => <p key={item.nodeId} className="studio-reject">{item.nodeName}: {item.detail}</p>)}
                        <div className="studio-sideform">
                          <label>Version<input value={database.version} onChange={(event) => updateDatabase(database.name, { version: event.target.value })} /></label>
                          <label>Storage MB<input type="number" value={database.diskMb} onChange={(event) => updateDatabase(database.name, { diskMb: Number(event.target.value) })} /></label>
                          <label>Memory MB<input type="number" value={database.ramMb} onChange={(event) => updateDatabase(database.name, { ramMb: Number(event.target.value) })} /></label>
                          <label>CPU<input type="number" step="0.1" value={database.cpu} onChange={(event) => updateDatabase(database.name, { cpu: Number(event.target.value) })} /></label>
                          <label>Backup
                            <select value={database.backup} onChange={(event) => updateDatabase(database.name, { backup: event.target.value as PlanDatabase['backup'] })}>
                              <option value="hourly">hourly</option>
                              <option value="daily">daily</option>
                              <option value="weekly">weekly</option>
                            </select>
                          </label>
                        </div>
                      </>
                    )}
                    {database.mode === 'existing' && (
                      <div className="studio-nodes">
                        {databases.filter((item) => item.engine === database.engine || (database.engine === 'postgres' && item.engine === 'postgres')).map((item) => (
                          <button key={item.id} className={database.existingId === item.id ? 'is-selected' : ''} onClick={() => updateDatabase(database.name, { existingId: item.id, existingName: item.name, node: item.nodeName })}>
                            <strong>{item.project}/{item.name}</strong>
                            <span>{item.status} · {item.nodeName ?? 'unplaced'} · existing data stays in place</span>
                          </button>
                        ))}
                        {!databases.length && <p className="studio-note">No existing Fleet databases are available in this workspace.</p>}
                      </div>
                    )}
                    {database.mode === 'external' && <p className="studio-note">Store {database.engine === 'redis' ? 'REDIS_URL' : 'DATABASE_URL'} as a write-only secret. The value never enters the manifest.</p>}
                  </article>
                )
              })}
            </section>
          )}

          {step === 'environment' && (
            <section className="studio-card">
              <h2>Environment</h2>
              <p>Secrets are write-only. Generated database URLs are injected after a managed database is linked.</p>
              {GROUPS.map((group) => {
                const items = plan.variables.filter((item) => item.group === group)
                if (!items.length) return null
                return (
                  <div key={group} className="studio-env-group">
                    <h3>{group}</h3>
                    {items.map((item) => {
                      const ready = item.source === 'generated' ? plan.databases.some((db) => db.mode !== 'skip' && (db.mode !== 'create' || db.node)) : item.sensitivity !== 'secret' || configured.includes(item.key)
                      return (
                        <div key={item.key} className={`studio-env ${ready ? 'is-ready' : 'is-missing'}`}>
                          <div>
                            <strong>{item.key}</strong>
                            <span> · {item.requirement} · {item.sensitivity} · {item.timing} · {item.source}{configured.includes(item.key) ? ' · stored' : ''}</span>
                          </div>
                          {item.source !== 'generated' && item.sensitivity === 'secret' && (
                            <div className="studio-secret">
                              <textarea aria-label={`Secret ${item.key}`} value={secretDrafts[item.key] ?? ''} onChange={(event) => setSecretDrafts((current) => ({ ...current, [item.key]: event.target.value }))} placeholder="Write-only value" />
                              <Button disabled={busy || !secretDrafts[item.key]} onClick={() => void storeSecret(item.key)}>Store</Button>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              })}
              <details>
                <summary>Import .env</summary>
                <textarea value={importText} onChange={(event) => {
                  setImportText(event.target.value)
                  setImportPreview(parseEnvImport(event.target.value).map((item) => ({ ...item, conflict: configured.includes(item.key) })))
                }} rows={6} placeholder="KEY=value" />
                {!!importPreview.length && (
                  <ul className="studio-import">
                    {importPreview.map((item) => <li key={item.key}>{item.key}{item.conflict ? ' · already stored' : ''}{item.empty ? ' · empty' : ''}</li>)}
                  </ul>
                )}
                <Button disabled={busy || !importPreview.length} onClick={() => void applyImport()}>Store imported keys</Button>
              </details>
            </section>
          )}

          {step === 'review' && (
            <section className="studio-card">
              <h2>Review</h2>
              <div className="studio-metrics">
                <div><span>Commit</span><strong>{inspect.repository.sha.slice(0, 12)}</strong></div>
                <div><span>Services</span><strong>{plan.services.map((service) => service.displayName).join(', ')}</strong></div>
                <div><span>Databases</span><strong>{plan.databases.map((database) => `${engineLabel(database.engine)}${database.node ? ` @ ${database.node}` : ''}`).join(', ') || 'none'}</strong></div>
                <div><span>Fleet</span><strong>{fleetName}</strong></div>
              </div>
              <label className="studio-confirm">
                <input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
                <span>Deploy this configuration to production</span>
              </label>
              <details open={yamlMode}>
                <summary>Advanced fleet.yaml</summary>
                <div className="studio-yaml-actions">
                  <Button onClick={() => void navigator.clipboard.writeText(manifest)}>Copy</Button>
                  <Button onClick={() => { const blob = new Blob([manifest], { type: 'text/yaml' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'fleet.yaml'; link.click(); URL.revokeObjectURL(url) }}>Download</Button>
                  <Button onClick={() => { setYamlMode(false); setPlan(inspect.plan); setManifest(inspect.manifest) }}>Reset</Button>
                </div>
                {yamlMode ? (
                  <textarea value={manifest} onChange={(event) => setManifest(event.target.value)} rows={16} />
                ) : (
                  <pre className="studio-yaml" dangerouslySetInnerHTML={{ __html: highlightYaml(manifest) }} />
                )}
                <Button onClick={() => setYamlMode((value) => !value)}>{yamlMode ? 'Use highlighted preview' : 'Edit YAML'}</Button>
              </details>
            </section>
          )}

          <div className="studio-nav">
            <Button disabled={stepIndex === 0} onClick={() => setStep(steps[stepIndex - 1]!)}>Back</Button>
            {step !== 'review' ? (
              <Button variant="primary" onClick={() => setStep(steps[stepIndex + 1]!)}>Continue</Button>
            ) : (
              <Button variant="primary" disabled={!confirm || busy || blocking.length > 0} onClick={() => void deploy()}>{busy ? 'Deploying…' : 'Create and deploy'}</Button>
            )}
          </div>
        </div>

        <aside className="studio-ready">
          <h2>Readiness</h2>
          <p className={blocking.length ? 'is-blocked' : 'is-ready'}>{blocking.length ? `${blocking.length} blocking issue${blocking.length === 1 ? '' : 's'}` : 'Ready to deploy'}</p>
          <ul>
            {blocking.map((issue) => (
              <li key={issue.id}><button onClick={() => setStep(issue.step === 'review' ? 'review' : issue.step)}>{issue.message}</button></li>
            ))}
            {warnings.map((issue) => <li key={issue.id} className="is-warn">{issue.message}</li>)}
          </ul>
          <div className="studio-ready-summary">
            <p>{plan.services.length} services</p>
            <p>{plan.databases.filter((database) => database.mode === 'create' && database.node).length}/{plan.databases.length} databases placed</p>
            <p>{configured.length} secrets stored</p>
          </div>
        </aside>
      </div>
    </div>
  )
}
