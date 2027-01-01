import type { Config } from '../config.js'
import { openSecret, sealSecret, type SealedSecret } from '../lib/crypto.js'

export function dnsEncryptionKey(config: Config): string {
  return config.DNS_CREDENTIAL_ENCRYPTION_KEY || config.SECRETS_MASTER_KEY
}

export function sealDnsSecret(value: string, config: Config): SealedSecret {
  return sealSecret(value, dnsEncryptionKey(config))
}

export function openDnsSecret(sealed: SealedSecret, config: Config): string {
  return openSecret(sealed, dnsEncryptionKey(config))
}

export function cloudflareOAuthConfigured(config: Config): boolean {
  return Boolean(config.CLOUDFLARE_OAUTH_CLIENT_ID && config.CLOUDFLARE_OAUTH_CLIENT_SECRET && config.CLOUDFLARE_OAUTH_REDIRECT_URI)
}

export function dnsRedirectUri(config: Config): string | null {
  if (config.CLOUDFLARE_OAUTH_REDIRECT_URI) return config.CLOUDFLARE_OAUTH_REDIRECT_URI
  if (config.PUBLIC_DASHBOARD_URL) return `${config.PUBLIC_DASHBOARD_URL.replace(/\/$/, '')}/api/integrations/cloudflare/callback`
  return null
}
