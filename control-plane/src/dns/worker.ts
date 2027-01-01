import type { AppContext } from '../api/context.js'

type Log = { error: (obj: unknown, msg?: string) => void }
import { advanceProvisioning, dueProvisioningIds, recheckActiveDomain, resumeStalledProvisioning } from './provision.js'
import { domainDnsConfigs } from '../db/schema.js'
import { eq } from 'drizzle-orm'

const INTERVAL_MS = 5000

export async function tickDomainProvisioning(ctx: AppContext, log?: Log): Promise<void> {
  await resumeStalledProvisioning(ctx)
  const ids = await dueProvisioningIds(ctx)
  for (const id of ids) {
    const [row] = await ctx.db.select({ state: domainDnsConfigs.state }).from(domainDnsConfigs).where(eq(domainDnsConfigs.id, id)).limit(1)
    try {
      if (row?.state === 'ACTIVE' || row?.state === 'DEGRADED') await recheckActiveDomain(ctx, id)
      else await advanceProvisioning(ctx, id)
    } catch (error) {
      log?.error({ err: error, configId: id }, 'domain provisioning tick failed')
    }
  }
}

export function startDomainWorker(ctx: AppContext, log?: Log): { stop: () => void } {
  const timer = setInterval(() => {
    void tickDomainProvisioning(ctx, log).catch((err) => log?.error({ err }, 'domain worker failed'))
  }, INTERVAL_MS)
  timer.unref()
  void tickDomainProvisioning(ctx, log).catch((err) => log?.error({ err }, 'domain worker failed'))
  return { stop: () => clearInterval(timer) }
}
