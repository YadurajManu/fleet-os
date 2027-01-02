import { test } from 'node:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { loadConfig } from '../src/config.js'
import { createContext, closeContext } from '../src/api/context.js'
import { orgs, dnsConnections } from '../src/db/schema.js'
import { sealDnsSecret, openDnsSecret } from '../src/dns/credentials.js'
import { connectionToken } from '../src/dns/provision.js'

test('concurrent workers share a single Cloudflare token rotation', async (t) => {
  const ctx = createContext(loadConfig({
    ...process.env,
    CLOUDFLARE_OAUTH_CLIENT_ID: 'test',
    CLOUDFLARE_OAUTH_CLIENT_SECRET: 'test',
    CLOUDFLARE_OAUTH_REDIRECT_URI: 'https://app.example.com/callback',
  }))
  const [org] = await ctx.db.insert(orgs).values({ name: 'refresh-' + Date.now() }).returning()
  try {
    const [connection] = await ctx.db.insert(dnsConnections).values({
      orgId: org!.id, authKind: 'oauth', provider: 'cloudflare',
      encryptedAccessToken: sealDnsSecret('old', ctx.config),
      encryptedRefreshToken: sealDnsSecret('original', ctx.config),
      tokenExpiresAt: new Date(0),
    }).returning()
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      return Response.json({ access_token: 'new', refresh_token: 'rotated', expires_in: 3600 })
    })
    const tokens = await Promise.all(Array.from({ length: 5 }, () => connectionToken(ctx, connection!.id)))
    assert.equal(fetch.mock.callCount(), 1)
    assert.ok(tokens.every(result => result.token === 'new'))
    const [saved] = await ctx.db.select().from(dnsConnections).where(eq(dnsConnections.id, connection!.id))
    assert.equal(openDnsSecret(saved!.encryptedRefreshToken!, ctx.config), 'rotated')
  } finally {
    await ctx.db.delete(orgs).where(eq(orgs.id, org!.id))
    await closeContext(ctx)
  }
})
