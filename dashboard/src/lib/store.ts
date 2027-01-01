import type { Service, StoreApp } from './api'

/** The project every store install belongs to. Matches the control plane. */
export const STORE_PROJECT = 'apps'

const repository = (image: string) => image.replace(/@.*$/, '').replace(/:[^:/]+$/, '')

/** The copies of an app already in this fleet, recognised by the image they run. */
export const installsOf = (app: StoreApp, services: Service[] = []) =>
  services.filter((s) => s.project === STORE_PROJECT && s.image && repository(s.image) === repository(app.image))

/** A name nothing in the fleet is using: `memos`, then `memos-2`. */
export function freeName(app: StoreApp, services: Service[] = []) {
  const taken = new Set(services.map((s) => s.name))
  const free = (name: string) => !taken.has(name) && !taken.has(`${name}-db`)
  if (free(app.slug)) return app.slug
  let n = 2
  while (!free(`${app.slug}-${n}`)) n++
  return `${app.slug}-${n}`
}
