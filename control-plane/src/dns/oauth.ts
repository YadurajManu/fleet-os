import { createHash, randomBytes } from 'node:crypto'
import type { Config } from '../config.js'
import { cloudflareOAuthConfigured, dnsRedirectUri } from './credentials.js'

/** Official endpoints from https://dash.cloudflare.com/.well-known/openid-configuration */
export const CLOUDFLARE_AUTHORIZE_URL = 'https://dash.cloudflare.com/oauth2/auth'
export const CLOUDFLARE_TOKEN_URL = 'https://dash.cloudflare.com/oauth2/token'
export const CLOUDFLARE_REVOKE_URL = 'https://dash.cloudflare.com/oauth2/revoke'
export const CLOUDFLARE_USERINFO_URL = 'https://dash.cloudflare.com/oauth2/userinfo'

export type TokenSet = {
  accessToken: string
  refreshToken: string | null
  expiresAt: Date | null
  scopes: string | null
}

export function newOAuthState(): string {
  return randomBytes(32).toString('base64url')
}

export function newPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

export function cloudflareAuthorizeUrl(config: Config, opts: { state: string; challenge: string }): string {
  const redirect = dnsRedirectUri(config)
  if (!cloudflareOAuthConfigured(config) || !redirect) {
    throw new Error('Cloudflare OAuth is not configured on this control plane')
  }
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.CLOUDFLARE_OAUTH_CLIENT_ID!,
    redirect_uri: redirect,
    scope: config.CLOUDFLARE_OAUTH_SCOPES,
    state: opts.state,
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
  })
  return `${CLOUDFLARE_AUTHORIZE_URL}?${params.toString()}`
}

function basicAuth(config: Config): string {
  return Buffer.from(`${config.CLOUDFLARE_OAUTH_CLIENT_ID}:${config.CLOUDFLARE_OAUTH_CLIENT_SECRET}`).toString('base64')
}

async function tokenRequest(config: Config, body: URLSearchParams, fetchImpl: typeof fetch): Promise<TokenSet> {
  const response = await fetchImpl(CLOUDFLARE_TOKEN_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Basic ${basicAuth(config)}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body,
  })
  const payload = await response.json().catch(() => ({})) as {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    scope?: string
    error?: string
    error_description?: string
  }
  if (!response.ok || !payload.access_token) {
    throw new Error(payload.error_description || payload.error || `Cloudflare token exchange failed (${response.status})`)
  }
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? null,
    expiresAt: payload.expires_in ? new Date(Date.now() + payload.expires_in * 1000) : null,
    scopes: payload.scope ?? null,
  }
}

export async function exchangeAuthorizationCode(
  config: Config,
  opts: { code: string; verifier: string },
  fetchImpl: typeof fetch = fetch,
): Promise<TokenSet> {
  const redirect = dnsRedirectUri(config)
  if (!redirect) throw new Error('Cloudflare OAuth redirect URI is not configured')
  return tokenRequest(config, new URLSearchParams({
    grant_type: 'authorization_code',
    code: opts.code,
    redirect_uri: redirect,
    code_verifier: opts.verifier,
  }), fetchImpl)
}

export async function refreshAccessToken(
  config: Config,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TokenSet> {
  return tokenRequest(config, new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  }), fetchImpl)
}

export async function revokeCloudflareToken(
  config: Config,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!cloudflareOAuthConfigured(config)) return
  await fetchImpl(CLOUDFLARE_REVOKE_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Basic ${basicAuth(config)}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ token }),
  }).catch(() => undefined)
}

export async function fetchCloudflareUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string | null; name: string | null }> {
  const response = await fetchImpl(CLOUDFLARE_USERINFO_URL, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
  }).catch(() => null)
  if (!response?.ok) return { id: null, name: null }
  const payload = await response.json().catch(() => ({})) as { sub?: string; name?: string; email?: string }
  return { id: payload.sub ?? null, name: payload.name ?? payload.email ?? null }
}
