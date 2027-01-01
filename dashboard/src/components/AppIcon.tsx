import type { StoreApp } from '../lib/api'
import { APP_ICONS } from '../lib/appIcons'

export function AppIcon({ app, size = 44 }: { app: Pick<StoreApp, 'slug' | 'name'>; size?: number }) {
  const icon = APP_ICONS[app.slug]
  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-[10px] border border-[var(--color-line)] bg-[var(--color-ink-800)]"
      style={{ width: size, height: size }}
    >
      {icon ? (
        <svg viewBox="0 0 24 24" width={size * 0.52} height={size * 0.52} fill={icon.color}>
          <path d={icon.path} />
        </svg>
      ) : (
        <span className="font-mono font-medium text-[var(--color-signal)]" style={{ fontSize: size * 0.42 }}>
          {app.name[0]}
        </span>
      )}
    </span>
  )
}
