export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail?: unknown) {
    super(message)
  }
}

// `?.` so the module is importable outside Vite (tests): under Vite
// `import.meta.env` is always defined and this is a no-op.
const BASE = import.meta.env?.VITE_API ?? '/api'
const STORE = 'fleet-os.session'

export type Session = { accessToken: string; refreshToken: string; email?: string }

export const session = {
  get(): Session | null {
    try {
      const raw = localStorage.getItem(STORE)
      return raw ? (JSON.parse(raw) as Session) : null
    } catch {
      return null
    }
  },
  set(s: Session) {
    localStorage.setItem(STORE, JSON.stringify(s))
  },
  clear() {
    localStorage.removeItem(STORE)
    // Also clear httpOnly cookies by sending a request to the server.
    // The server clears them on logout, but for a belt-and-suspenders
    // approach, the dashboard can call the server's logout endpoint.
  },
}

let refreshing: Promise<string | null> | null = null

/**
 * Refresh once, shared. Six panels polling at once would otherwise each fire
 * their own refresh on the same expiry, and since refresh tokens are single
 * use, all but the first would fail and log the user out.
 */
async function refreshAccessToken(): Promise<string | null> {
  if (refreshing) return refreshing
  const current = session.get()
  if (!current?.refreshToken) return null

  refreshing = (async () => {
    try {
      const res = await fetch(`${BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: current.refreshToken }),
      })
      if (!res.ok) {
        session.clear()
        return null
      }
      const tokens = (await res.json()) as { accessToken: string; refreshToken: string }
      session.set({ ...current, ...tokens })
      return tokens.accessToken
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

export async function api<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; auth?: boolean; signal?: AbortSignal; idempotencyKey?: string } = {}
): Promise<T> {
  const send = async (token?: string) =>
    fetch(BASE + path, {
      method: opts.method ?? 'GET',
      credentials: 'include',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
        ...(opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    })

  const needsAuth = opts.auth !== false
  let res = await send(needsAuth ? session.get()?.accessToken : undefined)

  if (res.status === 401 && needsAuth) {
    const fresh = await refreshAccessToken()
    if (fresh) res = await send(fresh)
  }

  const text = await res.text()
  let body: unknown
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }

  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string; detail?: unknown } })?.error
    throw new ApiError(res.status, err?.code ?? 'unknown', err?.message ?? `Request failed (${res.status})`, err?.detail)
  }
  return body as T
}

/* ── shapes the dashboard reads ─────────────────────────────────── */

export type Fleet = {
  id: string
  name: string
  orgId: string
  role: 'owner' | 'admin' | 'deployer' | 'viewer'
  defaultReclaimPolicy: string
  heartbeatIntervalSec: number
  heartbeatMissThreshold: number
  agentAutoUpgrade: boolean
}

export type Node = {
  id: string
  name: string
  arch: string
  os: string
  status: 'online' | 'offline' | 'cordoned' | 'draining'
  cpuCores: number
  ramMb: number
  diskMb: number
  /** Docker Engine capacity may differ from host capacity on Docker Desktop. */
  engineKind?: 'native' | 'docker-desktop' | null
  platform?: string | null
  effectiveMemBytes?: number | null
  hasGpu: boolean
  reliabilityTier: 'opportunistic' | 'standard' | 'high'
  tags: string[]
  live: boolean
  /**
   * An open reverse tunnel, as the control plane sees it right now.
   *
   * Not `telemetry.meshConnected`, which is the WireGuard mesh between nodes
   * and which the agent never actually sets — reading that is why every node
   * displayed "No Tunnel" while its tunnel was up.
   */
  tunnelConnected: boolean
  lastHeartbeatAt: string | null
  advertiseAddr: string | null
  agentVersion: string | null
  agentAutoUpgrade: boolean | null
  createdAt: string
  telemetry: {
    cpuPct: number
    ramUsedMb: number
    diskUsedMb: number
    /** Capacity. Null from agents that predate the field. */
    diskTotalMb: number | null
    meshConnected: boolean
    ageMs: number
    /*
     * Optional host metrics.
     *
     * The agent sends these with `omitempty` and omits rather than zeroes one
     * a platform cannot measure — a fabricated number is what made the Windows
     * disk figure wrong for months. Optional here for the same reason, so a
     * missing reading reads as missing rather than as zero.
     */
    netRxKbps?: number
    netTxKbps?: number
    load1?: number
    tempC?: number
    swapUsedMb?: number
    uptimeSec?: number
    containers: Array<{
      name: string
      id?: string
      image?: string
      state: string
      status?: string
      health?: string
      deployment_id?: string
      memory_mb?: number
      cpu_pct?: number
      restarts?: number
    }>
    runtime: { dockerAvailable: boolean; dockerVersion?: string; dockerApiVersion?: string; dockerError?: string; registryStatus?: 'ok' | 'failed' | 'not_tested'; registryError?: string; lastReconcileError?: string }
  } | null
}

export type Service = {
  id: string
  name: string
  /** The manifest these services came from; the dashboard groups by it. */
  project: string
  repoUrl: string | null
  image: string | null
  /**
   * The directory this service builds from, when it builds from source.
   *
   * With no repoUrl, that source only exists on whoever ran `fleet up`: the
   * CLI uploads it per deploy and the control plane discards it once the build
   * finishes. So the dashboard cannot deploy such a service — there is nothing
   * on the server to build.
   */
  secretRefs?: string[]
  buildSecretRefs?: string[]
  buildContext: string | null
  buildDockerfile?: string
  buildTarget?: string | null
  placementPolicy: 'pinned' | 'preferred' | 'flexible'
  pinnedNodeId: string | null
  requestRamMb: number
  /**
   * The most memory this service has actually been seen using, and since when.
   *
   * The reservation above is a number somebody guessed once — `fleet init`
   * writes 512Mi because 512Mi is a round number, and the scheduler then plans
   * capacity around it for the life of the service. This is what the node
   * measured. Null until the agent has reported one, which is honest: nothing
   * has been measured rather than nothing has been used.
   */
  observedRamPeakMb: number | null
  observedRamSince: string | null
  /**
   * What the node found when it asked this service which paths it answers.
   *
   * Only populated for a service that declares no health check, because that is
   * the only case where the answer is unknown. An empty array is a result and
   * not an absence: every candidate was tried and none answered, which is true
   * of an API behind a route prefix.
   */
  discoveredHealth: Array<{ path: string; status: number; bytes: number }> | null
  healthDisabled: boolean
  healthCheckPath: string | null
  requiresGpu: boolean
  persistentVolume: boolean
  volumeName: string | null
  hostname: string | null
  domain: string | null
  replicas: number
  minReliabilityTier: string
  compatibleArches: string[]
  current: { nodeId: string | null; nodeName: string | null; status: string; gitSha: string | null } | null
  /**
   * The most recent deployment whatever its outcome, so a service that is not
   * running can still say what happened to it and when. `current` is null in
   * exactly that case, which is why it cannot answer this on its own.
   */
  last: {
    id: string
    status: string
    failureReason: string | null
    startedAt: string
    finishedAt: string | null
    nodeName: string | null
    gitSha: string | null
  } | null
  /**
   * Failed deployments in the last week.
   *
   * A count, so the card can offer its history without the list carrying the
   * rows on every poll. The failures themselves come from /deployments when
   * somebody opens them.
   */
  recentFailures: number
}

/** An app in the store, as the catalog describes it. */
export type StoreApp = {
  slug: string
  name: string
  tagline: string
  description: string
  category: string
  website: string
  image: string
  ramMb: number
  database: string | null
  keepsData: boolean
  login: 'generated' | 'first-visit' | 'default' | 'none'
  next: string
}

/** The one response that carries a generated password. It is not stored. */
export type AppInstall = {
  app: string
  service: { id: string; name: string; url: string }
  database: { id: string; name: string } | null
  login:
    | { kind: 'generated'; username: string; password: string | null; secret: string }
    | { kind: 'default'; username: string; password: string }
    | { kind: 'first-visit' | 'none' }
}

export type PlacementMapNode = {
  id: string
  name: string
  arch: string
  status: string
  reliabilityTier: string
  ramMb: number
  freeRamMb: number
  loadFactor: number | null
  services: Array<{ name: string; policy: string; status: string }>
}

export type TimelineEvent = {
  at: string
  service: string
  reason: string
  from: string | null
  to: string | null
  detail: Record<string, unknown> | null
}

export type AlertRule = {
  id: string
  channelType: string
  eventTypes: string[]
  enabled: boolean
  target: string
  nodeDownCooldownMinutes: number
}

export type Deployment = {
  warnings?: string[]
  id: string
  gitSha: string | null
  status: string
  nodeName: string | null
  startedAt: string
  finishedAt: string | null
  failureReason: string | null
  imageTags: string[]
}

export type AuditEntry = {
  id: string
  action: string
  actorKind: string
  actorUserId: string | null
  actorEmail: string | null
  targetType: string
  targetId: string | null
  targetName: string | null
  metadata: Record<string, unknown> | null
  createdAt: string
}

export type AuditPage = {
  entries: AuditEntry[]
  nextCursor: { before: string; beforeId: string } | null
}


/** Authenticated SSE uses the same session and shared refresh attempt as JSON requests. */
export async function apiStream(path: string, signal: AbortSignal): Promise<Response> {
  const send = (token?: string) => fetch(BASE + path, {
    credentials: 'include',
    signal,
    headers: { accept: 'text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  })
  let response = await send(session.get()?.accessToken)
  if (response.status === 401) {
    const fresh = await refreshAccessToken()
    if (fresh) response = await send(fresh)
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null
    throw new ApiError(response.status, body?.error?.code ?? 'stream_failed', body?.error?.message ?? `Progress stream failed (${response.status})`)
  }
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
    throw new Error('Server returned an invalid progress stream.')
  return response
}
