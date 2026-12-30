import type { Dirent } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Detection } from './detect.js'

const copy = 'COPY --exclude=.git --exclude=node_modules --exclude=.env* .'

/** Strip JSONC line/block comments and trailing commas without evaluating code. */
function parseJsonc(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    // Strip strings safely so URLs like "https://..." are never treated as comments.
    const stripped = raw
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, match =>
        match.startsWith('"') ? match : ''
      )
      .replace(/,\s*([}\]])/g, '$1')
    try {
      const parsed = JSON.parse(stripped)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
}

function dockerfile(
  image: string,
  entry: string | null,
  locked: boolean,
  build: boolean,
  useStartTask: boolean,
  port: number,
) {
  const cacheLine = entry ? `RUN deno cache${locked ? ' --frozen' : ''} ./${entry}\n` : ''
  const buildLine = build ? 'RUN deno task build\n' : ''
  const cmd = useStartTask
    ? ['deno', 'task', 'start']
    : ['deno', 'run', '--allow-net', '--allow-env', '--allow-read', `./${entry}`]
  return `# syntax=docker/dockerfile:1
FROM ${image}
WORKDIR /app
${copy}
${cacheLine}${buildLine}ENV PORT=${port}
USER deno
EXPOSE ${port}
CMD ${JSON.stringify(cmd)}
`
}

function listenPort(source: string, task: string): number {
  const taskFlag = /--port(?:=|\s+)(\d+)\b/.exec(task)?.[1]
  // Ignore unrelated port literals (e.g. database connections) before the server call.
  const listener = source.search(/\bDeno\.serve\s*\(|\.listen\s*\(/)
  const literal = listener < 0
    ? null
    : /(?:\bport\s*:\s*|\.listen\s*\(\s*)(\d+)\s*(?=[,})])/.exec(source.slice(listener))
  const fallback = /Deno\.env\.get\(\s*['"]PORT['"]\s*\)\s*\)?\s*(?:\?\?|\|\|)\s*['"]?(\d+)\b/.exec(source)
  const port = Number(literal?.[1] ?? taskFlag ?? fallback?.[1])
  return port > 0 && port <= 65535 ? port : 8000
}

function taskEntry(task: string): string | undefined {
  return /\bdeno\s+(?:run|serve)\s+(?:--[\w=-]+\s+|-[A-Za-z]+\s+)*(\.?\/?[\w./-]+\.[cm]?[jt]sx?)\b/.exec(task)?.[1]
}

// Probe only files in the project root and src/. Never evaluate tasks or follow
// manifest paths outside the directory.
async function serverEntry(
  cwd: string,
  entries: Dirent[],
  config: Record<string, unknown> | null,
  task: string,
  hasConfig: boolean,
) {
  const files = entries.filter(e => e.isFile()).map(e => e.name)
  if (entries.some(e => e.isDirectory() && e.name === 'src')) {
    const src = await readdir(join(cwd, 'src'), { withFileTypes: true }).catch(() => [])
    files.push(...src.filter(e => e.isFile()).map(e => `src/${e.name}`))
  }
  const exportEntry = typeof config?.exports === 'string' ? config.exports : undefined
  const conventional = files
    .filter(f => /^(?:src\/)?(?:main|server|app|index|mod)\.[cm]?[jt]sx?$/.test(f))
    .sort()
  const candidates = new Set([taskEntry(task), exportEntry, ...conventional])
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const file = candidate.replace(/^\.\//, '')
    if (!/^(?:src\/)?[\w.-]+\.[cm]?[jt]sx?$/.test(file) || !files.includes(file)) continue
    const info = await stat(join(cwd, file)).catch(() => null)
    if (!info || info.size > 512 * 1024) continue
    const source = (await readFile(join(cwd, file), 'utf8').catch(() => '')).replace(
      /^\s*\/\/.*$|\/\*[\s\S]*?\*\//gm,
      '',
    )
    const native = /\bDeno\.serve\s*\(/.test(source)
    const handler = /export\s+default\s+\{[\s\S]*?\bfetch\s*[:(,}]/.test(source)
    const listener = /\.listen\s*\(/.test(source)
    if (native || (hasConfig && (handler || listener))) {
      return { file, source, native }
    }
  }
}

function frameworkLabel(config: Record<string, unknown> | null): string {
  const imports = config?.imports
  const values = imports && typeof imports === 'object'
    ? Object.entries(imports as Record<string, unknown>)
        .map(([k, v]) => `${k} ${typeof v === 'string' ? v : ''}`)
        .join('\n')
    : ''
  if (/\$fresh\/|@fresh\/core|deno\.land\/x\/fresh\b/.test(values)) return 'Deno (Fresh)'
  if (/@oak\/oak|deno\.land\/x\/oak\b/.test(values)) return 'Deno (Oak)'
  if (/@hono\/hono|npm:hono\b|deno\.land\/x\/hono\b/.test(values)) return 'Deno (Hono)'
  return 'Deno'
}

export async function detectDeno(
  cwd: string,
  entries: Dirent[],
): Promise<Detection | null> {
  const files = new Set(entries.filter(e => e.isFile()).map(e => e.name))
  const configFile = files.has('deno.json')
    ? 'deno.json'
    : files.has('deno.jsonc')
      ? 'deno.jsonc'
      : null
  const locked = files.has('deno.lock')
  const hasConfig = Boolean(configFile || locked)

  const config = configFile
    ? parseJsonc(await readFile(join(cwd, configFile), 'utf8').catch(() => ''))
    : null
  const tasks = config?.tasks && typeof config.tasks === 'object'
    ? (config.tasks as Record<string, unknown>)
    : {}
  const start = typeof tasks.start === 'string' ? tasks.start.trim() : ''
  const dev = typeof tasks.dev === 'string' ? tasks.dev.trim() : ''
  const build = typeof tasks.build === 'string' && Boolean(tasks.build.trim())

  const entry = await serverEntry(cwd, entries, config, start || dev, hasConfig)
  if (!hasConfig && !entry?.native) return null
  if (!start && !entry) return null

  const pin = files.has('.deno-version')
    ? await readFile(join(cwd, '.deno-version'), 'utf8').catch(() => '')
    : ''
  const version = /^v?(\d+\.\d+\.\d+)$/.exec(pin.trim())?.[1] ?? '2'
  const image = `denoland/deno:${version}`
  const port = listenPort(entry?.source ?? '', start || dev)
  const useStartTask = Boolean(start && !/--watch\b/.test(start))
  const targetEntry = entry?.file ?? null
  if (!useStartTask && !targetEntry) return null

  return {
    framework: 'deno',
    label: frameworkLabel(config),
    port,
    healthPath: null,
    dockerfile: dockerfile(image, targetEntry, locked, build, useStartTask, port),
    hasDockerfile: false,
  }
}
