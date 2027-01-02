/**
 * Vendored from cli/src/detect.ts so the control-plane image can inspect
 * repositories with the same deterministic rules as `fleet init`. Keep this
 * file aligned with the CLI source.
 *
 * Framework detection engine.
 *
 * Inspects the current working directory for well-known project signals and
 * returns everything `fleet init` needs to scaffold both a Dockerfile and a
 * fleet.yaml. Detection is deliberately shallow — fast, no child_process, no
 * network. A wrong guess is corrected with a one-line edit rather than a
 * five-minute hang.
 */
import { readFile, access, readdir, stat } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { phpWebApp } from './php.js'
import { mixApplication } from './elixir.js'
import { detectBun } from './bun.js'
import { detectDeno } from './deno.js'

export type Framework =
  | 'nextjs'
  | 'vite'
  | 'node'
  | 'python'
  | 'go'
  | 'rust'
  | 'dotnet'
  | 'ruby'
  | 'java'
  | 'php'
  | 'elixir'
  | 'bun'
  | 'deno'
  | 'static'
  | 'unknown'

export type Detection = {
  framework: Framework
  label: string
  port: number
  /**
   * Where to probe, or null when nothing here is worth probing.
   *
   * Null on purpose, and not a default of "/". A guessed path that is wrong
   * does not degrade to "no health check" -- it fails every probe for ever,
   * and the deploy then sits at "deploying" while the service runs and serves
   * traffic correctly. That is strictly worse than having no check at all,
   * where container state decides and the service comes up. So a path is
   * emitted only for frameworks that genuinely answer at the root; /health and
   * /healthz are conventions, not guarantees, and inventing one for an API
   * that does not implement it is how a working deploy gets stuck.
   */
  healthPath: string | null
  /** Dockerfile contents, or null when the project already has one. */
  dockerfile: string | null
  /** Whether a user-supplied Dockerfile already existed. */
  hasDockerfile: boolean
  /** Worker services have no public listener and should not get an ingress host. */
  internal?: boolean
  /** Runtime secret names read directly by application configuration. */
  requiredSecrets?: string[]
}

const exists = async (path: string) => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const readJson = async (path: string): Promise<Record<string, unknown> | null> => {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

const readText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** Extract EXPOSE port from an existing Dockerfile. */
function parseExpose(dockerfile: string): number | null {
  const match = dockerfile.match(/^EXPOSE\s+(\d+)/m)
  return match ? parseInt(match[1]!, 10) : null
}

const hasDep = (pkg: Record<string, unknown>, name: string): boolean => {
  const deps = pkg.dependencies as Record<string, string> | undefined
  const devDeps = pkg.devDependencies as Record<string, string> | undefined
  return Boolean(deps?.[name] || devDeps?.[name])
}

// ── Dockerfile templates ────────────────────────────────────────────────

const NPM_BUILD = `FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
RUN npm run build`

const NEXTJS_DOCKERFILE = (bunBuild?: string) => `# syntax=docker/dockerfile:1
# --- Build ---
${bunBuild ?? NPM_BUILD}
RUN mkdir -p public

# --- Run ---
FROM node:22-${bunBuild ? 'bookworm-slim' : 'alpine'} AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
EXPOSE 3000
CMD ["node", "server.js"]
`

const VITE_DOCKERFILE = (build = NPM_BUILD) => `# syntax=docker/dockerfile:1
# --- Build ---
${build}

# --- Serve ---
FROM nginx:1.27-alpine
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`

const NODE_DOCKERFILE = `# syntax=docker/dockerfile:1
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev
COPY . .
EXPOSE 3000
CMD ["node", "src/index.js"]
`

/**
 * `--mount=type=cache` rather than `--no-cache-dir`.
 *
 * The two look interchangeable and are opposites. `--no-cache-dir` tells pip to
 * keep no wheel cache *inside the layer*, which keeps the image small and makes
 * every rebuild download and recompile from nothing. A BuildKit cache mount
 * lives outside the image entirely — it is not a layer, so it adds nothing to
 * the final size — and survives between builds, so a rebuild that changes only
 * application source reuses every wheel it already has.
 *
 * That is the difference between a two-minute rebuild and a twenty-minute one
 * for anything with `cryptography` or `psycopg2` in it, and more again when the
 * build is emulated.
 *
 * The syntax line is required: `RUN --mount` is a Dockerfile frontend feature,
 * and without it an older builder fails on the flag rather than ignoring it.
 */
const PYTHON_DOCKERFILE = (
  entry: string,
  usesPoetry: boolean,
) => `# syntax=docker/dockerfile:1
FROM python:3.12-slim
WORKDIR /app
${
  usesPoetry
    ? `COPY pyproject.toml poetry.lock* ./
RUN --mount=type=cache,target=/root/.cache/pip \\
    --mount=type=cache,target=/root/.cache/pypoetry \\
    pip install poetry && poetry config virtualenvs.create false && poetry install --no-interaction --no-ansi --no-dev`
    : `COPY requirements*.txt ./
RUN --mount=type=cache,target=/root/.cache/pip \\
    pip install -r requirements.txt`
}
COPY . .
EXPOSE 8000
CMD ["python", "-m", "${entry}"]
`

const GO_DOCKERFILE = (module: string) => `# syntax=docker/dockerfile:1
# --- Build ---
FROM golang:1.24-alpine AS builder
WORKDIR /app
COPY go.mod go.sum* ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
RUN --mount=type=cache,target=/go/pkg/mod \\
    --mount=type=cache,target=/root/.cache/go-build \\
    CGO_ENABLED=0 go build -o /server .

# --- Run ---
FROM alpine:3.21
COPY --from=builder /server /server
EXPOSE 8080
CMD ["/server"]
`

const RUST_DOCKERFILE = `# syntax=docker/dockerfile:1
# --- Build ---
FROM rust:1.87-slim AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock* ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \\
    mkdir src && echo 'fn main(){}' > src/main.rs && cargo build --release && rm -rf src
COPY . .
# Only the registry is cached, deliberately. A cache mount on /app/target would
# speed the compile up and put the binary somewhere the runtime stage cannot
# copy from: a mount is not part of the image, so "COPY --from=builder
# /app/target/release/*" would find an empty directory and the image would
# build cleanly and contain nothing.
RUN --mount=type=cache,target=/usr/local/cargo/registry \\
    cargo build --release

# --- Run ---
FROM debian:bookworm-slim
COPY --from=builder /app/target/release/* /usr/local/bin/app
EXPOSE 8080
CMD ["app"]
`

const DOTNET_DOCKERFILE = (
  projectFile: string,
  assemblyName: string,
  version: string,
  web: boolean,
  targetFramework?: string,
) => `# syntax=docker/dockerfile:1
# --- Build ---
FROM mcr.microsoft.com/dotnet/sdk:${version} AS builder
WORKDIR /src
COPY . .
RUN dotnet publish '${projectFile.replaceAll("'", "'\\''")}' --configuration Release${targetFramework ? ` --framework ${targetFramework}` : ''} --output /app/publish

# --- Run ---
FROM mcr.microsoft.com/dotnet/${web ? 'aspnet' : 'runtime'}:${version}
WORKDIR /app
COPY --from=builder /app/publish .
${web ? 'ENV ASPNETCORE_URLS=http://+:8080\nEXPOSE 8080\n' : ''}ENTRYPOINT ["dotnet", ${JSON.stringify(assemblyName + '.dll')}]
`

const RUBY_DOCKERFILE = (version: string, rails: boolean, puma: boolean) => `# syntax=docker/dockerfile:1
# --- Build ---
FROM ruby:${version}-slim AS builder
WORKDIR /app
ENV RAILS_ENV=production RACK_ENV=production BUNDLE_WITHOUT=development:test
RUN apt-get update && apt-get install -y --no-install-recommends build-essential git libpq-dev libsqlite3-dev libyaml-dev pkg-config && rm -rf /var/lib/apt/lists/*
COPY . .
RUN bundle install

# --- Run ---
FROM ruby:${version}-slim
WORKDIR /app
ENV RAILS_ENV=production RACK_ENV=production BUNDLE_WITHOUT=development:test
RUN apt-get update && apt-get install -y --no-install-recommends libpq5 libsqlite3-0 libyaml-0-2 && rm -rf /var/lib/apt/lists/*
COPY --from=builder /usr/local/bundle /usr/local/bundle
COPY --from=builder /app /app
EXPOSE 3000
CMD ${JSON.stringify(rails
  ? ['bundle', 'exec', 'rails', 'server', '-b', '0.0.0.0', '-p', '3000']
  : puma
    ? ['bundle', 'exec', 'puma', '-b', 'tcp://0.0.0.0:3000', 'config.ru']
    : ['bundle', 'exec', 'rackup', '--host', '0.0.0.0', '--port', '3000', 'config.ru'])}
`

const JAVA_DOCKERFILE = (version: number, tool: 'maven' | 'gradle', wrapper: boolean, port: number, internal: boolean) => {
  const gradleTools = tool === 'gradle' && !wrapper
    ? `FROM gradle:${version === 25 ? '9-jdk25' : '8-jdk17'} AS gradle-tools\n`
    : ''
  const builder = tool === 'maven'
    ? `maven:3-eclipse-temurin-${version}`
    : `eclipse-temurin:${version}-jdk`
  const gradleCopy = gradleTools
    ? 'COPY --from=gradle-tools /opt/gradle /opt/gradle\nENV PATH="/opt/gradle/bin:${PATH}"\n'
    : ''
  const command = tool === 'maven'
    ? `${wrapper ? 'sh ./mvnw' : 'mvn'} -B -DskipTests package`
    : `${wrapper ? 'sh ./gradlew' : 'gradle'} --no-daemon bootJar`
  const output = tool === 'maven' ? 'target' : 'build/libs'
  return `# syntax=docker/dockerfile:1
${gradleTools}# --- Build ---
FROM ${builder} AS builder
${gradleCopy}WORKDIR /app
COPY . .
RUN ${command}
# Ignore auxiliary jars and require exactly one application artifact.
RUN set -e; count=0; for jar in ${output}/*.jar; do \\
    [ -f "$jar" ] || continue; \\
    case "$jar" in *-sources.jar|*-javadoc.jar|*-tests.jar|*-plain.jar) continue ;; esac; \\
    cp "$jar" /app.jar; count=$((count + 1)); \\
  done; [ "$count" -eq 1 ] || { echo "Expected exactly one application jar, found $count" >&2; exit 1; }

# --- Run ---
FROM eclipse-temurin:${version}-jre
WORKDIR /app
COPY --from=builder /app.jar /app/app.jar
${internal ? '' : `ENV SERVER_PORT=${port}\nEXPOSE ${port}\n`}ENTRYPOINT ["java", "-jar", "/app/app.jar"]
`
}

async function detectSpringBoot(cwd: string): Promise<Detection | null> {
  const pom = (await readText(join(cwd, 'pom.xml')) ?? '').replace(/<!--[\s\S]*?-->/g, '')
  const gradle = (await readText(join(cwd, 'build.gradle')) ??
    await readText(join(cwd, 'build.gradle.kts')) ?? '')
  const catalog = await readText(join(cwd, 'gradle', 'libs.versions.toml')) ?? ''
  const mavenBoot = /<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(pom) &&
    !/<packaging>\s*pom\s*<\/packaging>/.test(pom)
  const gradleBoot = /\bid\s*(?:\(\s*)?["']org\.springframework\.boot["']/.test(gradle) ||
    (/alias\s*\(\s*libs\.plugins\.spring\.boot\s*\)/.test(gradle) && /org\.springframework\.boot/.test(catalog))
  const tool = mavenBoot ? 'maven' : gradleBoot ? 'gradle' : null
  if (!tool) return null

  const versionText = tool === 'maven'
    ? /<(?:java\.version|maven\.compiler\.(?:release|target|source))>\s*([^<]+)\s*<\//.exec(pom)?.[1]
    : /(?:JavaLanguageVersion\.of\s*\(\s*|JavaVersion\.VERSION_|(?:sourceCompatibility|targetCompatibility)\s*=?\s*['"]?)(\d+(?:[._]\d+)?)/.exec(gradle)?.[1]
  const major = /^(?:1[._])?(\d+)/.exec(versionText?.trim() ?? '')?.[1]
  const version = major && [8, 11, 17, 21, 25].includes(Number(major)) ? Number(major) : 21
  const properties = await readText(join(cwd, 'src/main/resources/application.properties')) ?? ''
  const yaml = await readText(join(cwd, 'src/main/resources/application.yml')) ??
    await readText(join(cwd, 'src/main/resources/application.yaml')) ?? ''
  let config: { server?: { port?: unknown }; spring?: { main?: { 'web-application-type'?: unknown } } } = {}
  try {
    config = parseYaml(yaml) ?? {}
  } catch {
    // Multi-document or invalid YAML cannot be safely inferred here.
  }
  const rawPort = /^\s*server\.port\s*=\s*(\d+)\s*$/m.exec(properties)?.[1] ?? config.server?.port
  const port = Number(rawPort)
  const validPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 8080
  const internal = /^\s*spring\.main\.web-application-type\s*=\s*none\s*$/m.test(properties) ||
    config.spring?.main?.['web-application-type'] === 'none'
  const wrapper = await exists(join(cwd, tool === 'maven' ? 'mvnw' : 'gradlew'))
  return {
    framework: 'java',
    label: `Java (Spring Boot, ${tool === 'maven' ? 'Maven' : 'Gradle'})`,
    port: validPort,
    healthPath: null,
    dockerfile: JAVA_DOCKERFILE(version, tool, wrapper, validPort, internal),
    hasDockerfile: false,
    ...(internal ? { internal: true } : {}),
  }
}

// ── Detection logic ─────────────────────────────────────────────────────

export async function detect(cwd: string = process.cwd()): Promise<Detection> {
  const hasDockerfile = await exists(join(cwd, 'Dockerfile'))

  // When a Dockerfile already exists, read its EXPOSE and skip auto-generation.
  if (hasDockerfile) {
    const df = await readText(join(cwd, 'Dockerfile'))
    const port = (df && parseExpose(df)) || 3000
    return {
      framework: 'unknown',
      label: 'existing Dockerfile',
      port,
      healthPath: null,
      dockerfile: null,
      hasDockerfile: true,
    }
  }

  const mix = await readText(join(cwd, 'mix.exs'))
  if (mix) {
    const app = mixApplication(
      mix,
      await readText(join(cwd, 'config/runtime.exs')) ?? '',
      await readText(join(cwd, '.elixir-version')) ?? '',
      await readText(join(cwd, '.tool-versions')) ?? '',
    )
    if (app) return app
  }

  const pkg = await readJson(join(cwd, 'package.json'))
  // Laravel can have Vite too. A Composer file alone could be a library.
  for (const entry of ['public/index.php', 'index.php']) {
    if (!(await stat(join(cwd, entry)).catch(() => null))?.isFile()) continue
    const vite = pkg && hasDep(pkg, 'laravel-vite-plugin') &&
      (pkg.scripts as Record<string, unknown> | undefined)?.build === 'vite build'
    let npm: 'ci' | 'install' | undefined
    if (vite) {
      if (await exists(join(cwd, 'package-lock.json'))) npm = 'ci'
      else {
        const otherLocks = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb']
        const present = await Promise.all(otherLocks.map(file => exists(join(cwd, file))))
        if (!present.some(Boolean)) npm = 'install'
      }
    }
    return phpWebApp(
      entry === 'public/index.php',
      await readJson(join(cwd, 'composer.json')),
      await readText(join(cwd, '.php-version')),
      npm,
    )
  }

  // Rails often has a package.json for frontend assets. Prefer the runnable
  // Ruby application when both ecosystems are present.
  const gemfile = await readText(join(cwd, 'Gemfile'))
  if (gemfile) {
    const rails = /^\s*gem\s*(?:\(\s*)?["']rails["']/m.test(gemfile)
    if (rails || await exists(join(cwd, 'config.ru'))) {
      const rubyVersionFile = await readText(join(cwd, '.ruby-version'))
      const version = /^(?:ruby-)?(\d+\.\d+(?:\.\d+)?)\s*$/.exec(rubyVersionFile?.trim() ?? '')?.[1]
        ?? /^\s*ruby\s*(?:\(\s*)?["'](?:~>\s*)?(\d+\.\d+(?:\.\d+)?)["']/m.exec(gemfile)?.[1]
        ?? '3.4'
      const puma = /^\s*gem\s*(?:\(\s*)?["']puma["']/m.test(gemfile)
      return {
        framework: 'ruby',
        label: rails ? 'Ruby on Rails' : 'Ruby (Rack)',
        port: 3000,
        healthPath: null,
        dockerfile: RUBY_DOCKERFILE(version, rails, puma),
        hasDockerfile: false,
      }
    }
  }

  // Spring Boot projects may also contain a frontend package.json.
  const springBoot = await detectSpringBoot(cwd)
  if (springBoot) return springBoot

  const entries = await readdir(cwd, { withFileTypes: true }).catch(() => [])
  const deno = await detectDeno(cwd, entries)
  if (deno) return deno
  const next = pkg && hasDep(pkg, 'next')
  const vite = pkg && ['vite', '@vitejs/plugin-react', '@sveltejs/vite-plugin-svelte'].some(dep => hasDep(pkg, dep))
  const bun = await detectBun(cwd, pkg, entries, Boolean(next || vite))
  if (bun.service) return bun.service

  // ── Node-based frameworks ──
  if (pkg) {
    // Next.js
    if (next) {
      return {
        framework: 'nextjs',
        label: bun.build ? 'Next.js (Bun)' : 'Next.js',
        port: 3000,
        healthPath: '/',
        dockerfile: NEXTJS_DOCKERFILE(bun.build),
        hasDockerfile: false,
      }
    }

    // Vite / React / Vue / Svelte / SvelteKit
    if (vite) {
      return {
        framework: 'vite',
        label: bun.build ? 'Vite (Bun)' : 'Vite',
        port: 80,
        healthPath: '/',
        dockerfile: VITE_DOCKERFILE(bun.build),
        hasDockerfile: false,
      }
    }

    // Node API servers
    if (
      hasDep(pkg, 'express') ||
      hasDep(pkg, 'fastify') ||
      hasDep(pkg, '@nestjs/core') ||
      hasDep(pkg, 'hono') ||
      hasDep(pkg, 'koa')
    ) {
      return {
        framework: 'node',
        label: 'Node.js API',
        port: 3000,
        healthPath: null,
        dockerfile: NODE_DOCKERFILE,
        hasDockerfile: false,
      }
    }
  }

  // ── Python ──
  const hasRequirements = await exists(join(cwd, 'requirements.txt'))
  const hasPyproject = await exists(join(cwd, 'pyproject.toml'))
  if (hasRequirements || hasPyproject) {
    // Try to guess the ASGI/WSGI framework
    const reqText =
      (await readText(join(cwd, 'requirements.txt'))) ??
      (await readText(join(cwd, 'pyproject.toml'))) ??
      ''
    const isFastapi = /fastapi/i.test(reqText)
    const isFlask = /flask/i.test(reqText)
    const isDjango = /django/i.test(reqText)

    const entry = isDjango
      ? `django`
      : isFastapi
        ? `uvicorn main:app --host 0.0.0.0 --port 8000`.split(' ')[0]!
        : isFlask
          ? `flask`
          : 'app'

    // For FastAPI, override CMD to use uvicorn properly
    const pythonDF = isFastapi
      ? PYTHON_DOCKERFILE(entry, hasPyproject && !hasRequirements).replace(
          `CMD ["python", "-m", "${entry}"]`,
          `CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]`
        )
      : isDjango
        ? PYTHON_DOCKERFILE(entry, hasPyproject && !hasRequirements).replace(
            `CMD ["python", "-m", "${entry}"]`,
            `CMD ["python", "manage.py", "runserver", "0.0.0.0:8000"]`
          )
        : PYTHON_DOCKERFILE(entry, hasPyproject && !hasRequirements)

    return {
      framework: 'python',
      label: isFastapi ? 'Python (FastAPI)' : isDjango ? 'Python (Django)' : isFlask ? 'Python (Flask)' : 'Python',
      port: 8000,
      healthPath: null,
      dockerfile: pythonDF,
      hasDockerfile: false,
    }
  }

  // ── Go ──
  const goMod = await readText(join(cwd, 'go.mod'))
  if (goMod) {
    const moduleMatch = goMod.match(/^module\s+(.+)$/m)
    const moduleName = moduleMatch?.[1] ?? basename(cwd)
    return {
      framework: 'go',
      label: 'Go',
      port: 8080,
      healthPath: null,
      dockerfile: GO_DOCKERFILE(moduleName),
      hasDockerfile: false,
    }
  }

  // ── Rust ──
  if (await exists(join(cwd, 'Cargo.toml'))) {
    return {
      framework: 'rust',
      label: 'Rust',
      port: 8080,
      healthPath: null,
      dockerfile: RUST_DOCKERFILE,
      hasDockerfile: false,
    }
  }

  // ── .NET ──
  // Only select an unambiguous executable project. A class library is not a
  // service, and guessing between several root projects can generate a cleanly
  // building container that starts the wrong application.
  const projects = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.csproj'))
    .map((entry) => entry.name)
    .sort()
  const candidates = await Promise.all(projects.map(async (projectFile) => {
    const source = await readText(join(cwd, projectFile)) ?? ''
    const sdk = /<Project\b[^>]*\bSdk\s*=\s*["']([^"']+)["']/i.exec(source)?.[1] ?? ''
    const web = /Microsoft\.NET\.Sdk\.Web/i.test(sdk) || /<FrameworkReference\s+Include=["']Microsoft\.AspNetCore\.App["']/i.test(source)
    const executable = web || /Microsoft\.NET\.Sdk\.Worker/i.test(sdk) || /<OutputType>\s*Exe\s*<\/OutputType>/i.test(source)
    const framework = /<TargetFrameworks?>\s*([^<]+)\s*<\/TargetFrameworks?>/i.exec(source)?.[1]?.split(';')[0]?.trim()
    const versionMatch = framework && /^(?:netcoreapp|net)?(\d+\.\d+)/i.exec(framework)
    const version = versionMatch?.[1] ?? '10.0'
    const assemblyName = /<AssemblyName>\s*([^<]+)\s*<\/AssemblyName>/i.exec(source)?.[1]?.trim()
    return {
      projectFile,
      executable,
      web,
      framework: framework && /^[\w.-]+$/.test(framework) ? framework : undefined,
      version,
      assemblyName: assemblyName && /^[\w.-]+$/.test(assemblyName)
        ? assemblyName
        : basename(projectFile, '.csproj'),
    }
  }))
  const executableProjects = candidates.filter((project) => project.executable)
  const directoryProject = executableProjects.find((project) => basename(cwd) === basename(project.projectFile, '.csproj'))
  const project = directoryProject ?? (executableProjects.length === 1 ? executableProjects[0] : undefined)
  if (project) {
    return {
      framework: 'dotnet',
      label: project.web ? '.NET / ASP.NET Core' : '.NET worker',
      port: 8080,
      healthPath: null,
      dockerfile: DOTNET_DOCKERFILE(
        project.projectFile,
        project.assemblyName,
        project.version,
        project.web,
        project.framework,
      ),
      hasDockerfile: false,
      ...(!project.web ? { internal: true } : {}),
    }
  }

  // ── Static / unknown ──
  // If there's an index.html, it's probably a static site
  if (await exists(join(cwd, 'index.html'))) {
    return {
      framework: 'static',
      label: 'Static site',
      port: 80,
      healthPath: '/',
      dockerfile: null,
      hasDockerfile: false,
    }
  }

  return {
    framework: 'unknown',
    label: 'unknown project',
    port: 3000,
    healthPath: null,
    dockerfile: null,
    hasDockerfile: false,
  }
}

// ── Manifest template ───────────────────────────────────────────────────

export function manifestTemplate(
  name: string,
  d: Detection,
): string {
  const build = d.hasDockerfile || d.dockerfile ? 'build: .' : `image: nginx:1.27`
  return `fleet: homelab

services:
  ${name}:
    ${build}
${d.internal ? '    internal: true\n' : ''}    placement: flexible
${d.requiredSecrets?.length ? `    secrets: [${d.requiredSecrets.join(', ')}]\n` : ''}    container_port: ${d.port}
    resources: { ram: 512Mi, cpu: 0.5 }
${d.healthPath ? `    health: { path: ${d.healthPath} }` : '    # Add a health check once a route returns 2xx.'}
    # domain: ${name}.yourdomain.dev
`
}
