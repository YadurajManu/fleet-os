import type { Detection } from './detect.js'

// Read conventional Mix declarations without evaluating project code.
const uncomment = (source: string) => source.replace(/^[ \t]*#.*$/gm, '')

export function mixDependencies(source: string): Set<string> {
  const deps = new Set<string>()
  for (const [, name, options] of uncomment(source).matchAll(/\{\s*:([a-z]\w*),\s*([^{}]*)\}/g)) {
    const only = /\bonly:\s*(\[[^\]]*\]|:\w+)/.exec(options!)?.[1]
    if (only && !/:prod\b/.test(only)) continue
    deps.add(name!)
  }
  return deps
}

function elixirVersion(mix: string, file: string, tools: string): string {
  const asdf = /^\s*elixir\s+(\S+)/m.exec(tools)?.[1]
  const required = /\belixir:\s*"(?:~>|>=|==)?\s*([^"]+)"/.exec(mix)?.[1]
  for (const value of [file.trim(), asdf, required]) {
    const match = value && /^(1\.\d+)(?:\.\d+)?(-otp-\d+)?$/.exec(value)
    if (match) return match[1]! + (match[2] ?? '')
  }
  return '1.18'
}

function phoenixPort(config: string): number {
  const fallback = /System\.get_env\(\s*"PORT"\s*(?:,\s*|\)\s*\|\|\s*)"(\d+)"/.exec(config)
  const fixed = /\bhttp:\s*\[[^\]]*?\bport:\s*(\d+)\b/.exec(config)
  const port = Number(fallback?.[1] ?? fixed?.[1])
  return port > 0 && port <= 65535 ? port : 4000
}

export function mixApplication(
  source: string,
  runtime: string,
  versionFile: string,
  toolVersions: string,
): Detection | null {
  const mix = uncomment(source)
  const app = /\bapp:\s*:([a-z][a-z0-9_]*)(?=\s*[,\]])/.exec(mix)?.[1]
  if (!app || /\bapps_path:/.test(mix)) return null

  const phoenix = mixDependencies(mix).has('phoenix')
  const config = uncomment(runtime)
  // A Mix library also declares an app name. Look for its OTP entry point.
  const supervised = /\bmod:\s*\{\s*[A-Z][\w.]*\s*,/.test(mix)
  if (!supervised && !(phoenix && /\bPHX_SERVER\b/.test(config))) return null
  const version = elixirVersion(mix, versionFile, toolVersions)
  const port = phoenixPort(config)
  const assets = phoenix && /"assets\.deploy"\s*:/.test(mix)
  const needsKey = /System\.(?:get_env|fetch_env!)\(\s*"SECRET_KEY_BASE"/.test(config)
  const dockerfile = `# syntax=docker/dockerfile:1
FROM elixir:${version}-slim AS builder
WORKDIR /app
ENV MIX_ENV=prod
RUN apt-get update && apt-get install -y --no-install-recommends build-essential git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN mix local.hex --force && mix local.rebar --force
COPY --exclude=.git --exclude=.env* --exclude=_build --exclude=deps --exclude=assets/node_modules . .
RUN mix deps.get --only prod && mix compile
${assets ? 'RUN mix assets.deploy\n' : ''}RUN mix release --path /release && test -x /release/bin/${app}

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 libncurses6 libssl3t64 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder --chown=nobody:nogroup /release/ ./
ENV LANG=C.UTF-8 RELEASE_DISTRIBUTION=none RELEASE_TMP=/tmp
USER nobody
${phoenix ? `ENV PHX_SERVER=true PORT=${port}\nEXPOSE ${port}\n` : ''}CMD ["bin/${app}", "start"]
`
  return {
    framework: 'elixir',
    label: phoenix ? 'Elixir (Phoenix)' : 'Elixir (OTP worker)',
    port,
    healthPath: null,
    dockerfile,
    hasDockerfile: false,
    ...(!phoenix ? { internal: true } : {}),
    ...(needsKey ? { requiredSecrets: ['SECRET_KEY_BASE'] } : {}),
  }
}
