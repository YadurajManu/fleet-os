import type { Dirent } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Detection } from './detect.js'

type BunProject = { build?: string; service?: Detection }

const copy = 'COPY --exclude=.git --exclude=node_modules --exclude=.env* --exclude=.npmrc . .'

function builder(image: string, install: string) {
  return `FROM ${image} AS builder
WORKDIR /app
${copy}
RUN ${install}
RUN bun run --bun build`
}

function dockerfile(image: string, install: string, build: boolean, entry: string, port: number) {
  return `# syntax=docker/dockerfile:1
${build ? builder(image, install) + '\n\n' : ''}FROM ${image}
WORKDIR /app
${build ? 'COPY --from=builder --exclude=node_modules /app/ ./' : copy}
${install ? `RUN ${install} --production\n` : ''}ENV NODE_ENV=production PORT=${port}
USER bun
EXPOSE ${port}
CMD ${JSON.stringify(['bun', 'run', '--bun', entry])}
`
}

function listenPort(source: string, config: string): number {
  const serve = /^\s*\[serve\][^\n]*\n([^[]*)/m.exec(config)?.[1] ?? ''
  // A database connection in the same file can have its own port.
  const listener = source.search(/\bserve\s*(?:<[^>]+>)?\s*\(|\.listen\s*\(|export\s+default\s*\{/)
  const literal = listener < 0 ? null
    : /(?:\bport\s*:\s*|\.listen\s*\(\s*)(\d+)\s*(?=[,})])/.exec(source.slice(listener))
  const fallback = /(?:Bun|process)\.env\.PORT\s*\)?\s*(?:\?\?|\|\|)\s*['"]?(\d+)\b/.exec(source)
  const port = Number(literal?.[1] ?? fallback?.[1] ?? /^\s*port\s*=\s*(\d+)\b/m.exec(serve)?.[1])
  return port > 0 && port <= 65535 ? port : 3000
}

// Probe only files in the project root and src/. Never evaluate package
// scripts or follow a manifest-supplied path outside the directory.
async function serverEntry(
  cwd: string, entries: Dirent[], pkg: Record<string, unknown> | null,
  script: string, bun: boolean, hono: boolean,
) {
  const files = entries.filter(e => e.isFile()).map(e => e.name)
  if (entries.some(e => e.isDirectory() && e.name === 'src')) {
    const src = await readdir(join(cwd, 'src'), { withFileTypes: true }).catch(() => [])
    files.push(...src.filter(e => e.isFile()).map(e => `src/${e.name}`))
  }
  const scriptFile = /\bbun\s+(?:run\s+)?(?:--[\w-]+\s+)*(\S+\.[cm]?[jt]sx?)\b/.exec(script)?.[1]
  const conventional = files.filter(f => /^(?:src\/)?(?:index|server|main|app)\.[cm]?[jt]sx?$/.test(f)).sort()
  const candidates = new Set([scriptFile, pkg?.module, pkg?.main, ...conventional])
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const file = candidate.replace(/^\.\//, '')
    if (!/^(?:src\/)?[\w.-]+\.[cm]?[jt]sx?$/.test(file) || !files.includes(file)) continue
    const path = join(cwd, file)
    const info = await stat(path).catch(() => null)
    if (!info || info.size > 512 * 1024) continue
    const source = (await readFile(path, 'utf8').catch(() => '')).replace(/^\s*\/\/.*$|\/\*[\s\S]*?\*\//gm, '')
    const namedServe = /\bimport\s*\{[^}]*\bserve\b[^}]*\}\s*from\s*['"]bun['"]/.test(source)
    const native = /\bBun\.serve\s*(?:<[^>]+>)?\s*\(/.test(source) || (namedServe && /\bserve\s*\(/.test(source))
    const handler = /export\s+default\s+\{[\s\S]*?\bfetch\s*[:(,}]/.test(source)
    const honoApp = hono && /\bnew\s+Hono\b/.test(source) && /export\s+default\s+/.test(source)
    if (native || (bun && (handler || /\.listen\s*\(/.test(source) || honoApp))) {
      return { file, source, native }
    }
  }
}

export async function detectBun(
  cwd: string, pkg: Record<string, unknown> | null, entries: Dirent[], frontend: boolean,
): Promise<BunProject> {
  const files = new Set(entries.filter(e => e.isFile()).map(e => e.name))
  const manager = typeof pkg?.packageManager === 'string' ? pkg.packageManager : ''
  const locked = files.has('bun.lock') || files.has('bun.lockb')
  const scripts = pkg?.scripts as Record<string, unknown> | undefined
  const start = typeof scripts?.start === 'string' ? scripts.start.trim() : ''
  const dev = typeof scripts?.dev === 'string' ? scripts.dev.trim() : ''
  const otherLock = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].some(file => files.has(file))
  const managed = manager ? /^bun(?:@|$)/.test(manager)
    : (locked && !otherLock) || files.has('bunfig.toml') || files.has('.bun-version')
  const bun = managed || /^bun\s/.test(start || dev) || Boolean((pkg?.engines as Record<string, unknown>)?.bun)
  const deps = new Set([...Object.keys(pkg?.dependencies ?? {}), ...Object.keys(pkg?.devDependencies ?? {})])
  const entry = await serverEntry(cwd, entries, pkg, start || dev, bun, deps.has('hono'))
  if (!bun && !entry?.native) return {}

  const pin = files.has('.bun-version') ? await readFile(join(cwd, '.bun-version'), 'utf8').catch(() => '') : ''
  const version = /^bun@(\d+\.\d+\.\d+)(?:\+[\w.-]+)?$/.exec(manager)?.[1]
    ?? /^v?(\d+\.\d+\.\d+)$/.exec(pin.trim())?.[1] ?? '1'
  const image = `oven/bun:${version}`
  const install = pkg ? `bun install${locked ? ' --frozen-lockfile' : ''}` : ''
  // A frontend can use Bun solely as its package manager and build tool.
  if (!entry && frontend) {
    return { build: builder(image, install) }
  }
  if (!start && !entry) return {}
  const config = files.has('bunfig.toml') ? await readFile(join(cwd, 'bunfig.toml'), 'utf8').catch(() => '') : ''
  const port = listenPort(entry?.source ?? '', config)
  const build = Boolean(start && typeof scripts?.build === 'string' && scripts.build.trim())
  const target = start ? 'start' : `./${entry!.file}`
  return {
    service: {
      framework: 'bun',
      label: deps.has('elysia') ? 'Bun (Elysia)' : deps.has('hono') ? 'Bun (Hono)' : 'Bun',
      port,
      healthPath: null,
      dockerfile: dockerfile(image, install, build, target, port),
      hasDockerfile: false,
    },
  }
}
