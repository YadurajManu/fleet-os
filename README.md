<div align="center">

# Fleet OS

**Deploy containers and databases to the hardware you already own.**

An open-source platform for building, placing, and running Linux workloads across Macs, Linux machines, and VPSs — even behind NAT.

[Quickstart](#quickstart) · [Features](#features) · [Architecture](#how-it-works) · [Languages](#supported-languages) · [Self-hosting](#documentation) · [Contributing](#contributing)

[![CI](https://github.com/YadurajManu/fleet-os/actions/workflows/ci.yml/badge.svg)](https://github.com/YadurajManu/fleet-os/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@yadurajfleetos/cli)](https://www.npmjs.com/package/@yadurajfleetos/cli)
[![License](https://img.shields.io/badge/license-Apache--2.0%20%2F%20Community-blue.svg)](#license)

</div>

---

Fleet OS connects your machines to a single control plane. Declare your app and databases in `fleet.yaml`, deploy from the CLI or GitHub, and serve public HTTPS traffic over outbound agent tunnels — no inbound router ports required on worker nodes.

## Features

| Capability | What it gives you |
| --- | --- |
| **NAT-friendly agents** | Agents open outbound WSS connections to the control plane. Worker nodes need no inbound port forwarding. |
| **Multi-arch delegated builds** | Opt-in BuildKit workers build on your own `amd64`, `arm64`, and `arm/v7` nodes with CPU, memory, concurrency, and monitored disk limits. |
| **Zero-config `fleet init`** | Auto-detects 12+ stacks and generates production Dockerfiles and `fleet.yaml` manifests automatically. |
| **Managed PostgreSQL & Redis** | Provision databases with encrypted backups, WAL/PITR restore, replicas, read-only endpoints, fenced promotion, and opt-in auto-failover. |
| **Names-only secret store** | Encrypted at rest and entered via CLI without echoing. The dashboard tracks readiness (`missing`, `service`, `fleet`, `unused`) without ever exposing values. |
| **Custom domains & HTTPS** | Every public service gets a permanent Fleet URL plus DNS-verified custom domains with Caddy on-demand TLS. |
| **Local snapshot provenance** | Preview exact file changes against the last successful release with `fleet changes` and deploy uncommitted local edits without pushing to Git. |
| **One operator plane** | Inspect placement decisions, build logs, live container tails, node health, and audit history across CLI and dashboard. |

## Quickstart

**Prerequisites**

- A reachable Fleet control plane, registry, and HTTPS ingress (for self-hosting, see [Self-hosting](docs/self-hosting.md)).
- At least one machine running Docker with a **Linux container engine** (Docker Desktop on macOS/Windows; native Windows containers are not supported).

### 1. Install the CLI and pair a node

```sh
npm install -g @yadurajfleetos/cli
fleet quickstart
```

`fleet quickstart` signs you in, pairs a machine if no node is online, and deploys a sample Nginx service. For a self-hosted control plane, authenticate first:

```sh
fleet auth login --api https://fleetapi.example.com
```

### 2. Declare your app in `fleet.yaml`

```yaml
fleet: homelab

services:
  api:
    build: .
    placement: flexible
    container_port: 8080
    resources: { ram: 256Mi, cpu: 0.5 }
    health: { path: /health }
```

To get started with a prebuilt image before enabling a builder node, replace `build: .` with `image: nginx:1.27-alpine` and `container_port: 80`.

### 3. Validate, deploy, and observe

```sh
fleet init                 # optional: generate Dockerfile + fleet.yaml
fleet validate             # lint manifest and placement rules
fleet up --yes             # apply and deploy
fleet logs api --follow    # stream build and container logs
fleet open api             # open the public HTTPS URL
```

After editing locally, run `fleet changes api` to compare included files against the last running release, then `fleet deploy api` to roll out the new snapshot.

> **Release note:** This README documents current `main`. The [npm CLI](https://www.npmjs.com/package/@yadurajfleetos/cli) and [agent releases](https://github.com/YadurajManu/fleet-os/releases) are versioned separately and may lag `main`.

## How it works

```mermaid
flowchart LR
  User[CLI / Dashboard / GitHub] --> CP[Control plane]
  CP --> DB[(Postgres + Redis)]
  Agent[Go agent] -->|outbound WSS| CP
  CP -.->|build & reconcile over tunnel| Agent
  Agent --> Builder[Opt-in BuildKit worker]
  Builder -->|scoped push credential| Gateway[Direct TLS build gateway]
  Gateway --> Registry[Private registry]
  Agent -->|pull immutable digest| Registry
  Agent --> App[Linux containers & DBs]
  Visitor[Public HTTPS traffic] --> Edge[Caddy / ingress]
  Edge --> CP
  CP -.->|request over tunnel| Agent
```

- **Control plane** owns desired state, scheduling, durable build jobs, secret encryption, ingress routing, and audit logs.
- **Agents** run outbound from your hardware, reconcile Docker state, enforce health checks, and optionally execute isolated BuildKit builds.
- **Build & runtime nodes can differ.** Multi-platform planning and digest-pinned deployment ensure every node pulls the exact image it was built for.

[Read the full architecture guide →](docs/ARCHITECTURE.md)

## Supported languages

`fleet init` detects your project and generates a production Dockerfile automatically (an existing `Dockerfile` always takes priority):

| Stack | Detected signals |
| --- | --- |
| **Node.js / Next.js / Vite** | `package.json`, standalone Next.js, Vite static builds |
| **Bun** | `bun.lock` / `bun.lockb`, `bunfig.toml`, Hono, Elysia, `Bun.serve` |
| **Deno** | `deno.json` / `deno.jsonc`, `deno.lock`, Fresh, Oak, Hono, `Deno.serve` |
| **Python** | `requirements.txt`, `pyproject.toml` (FastAPI, Django, Flask) |
| **Go** | `go.mod` |
| **Rust** | `Cargo.toml` |
| **.NET** | `*.csproj` (ASP.NET Core web apps and internal workers) |
| **Ruby** | `Gemfile` (Rails and Rack apps with PostgreSQL detection) |
| **Java** | Maven / Gradle Spring Boot projects |
| **PHP** | `public/index.php` / `index.php` (Laravel, Symfony, plain PHP) |
| **Elixir** | `mix.exs` (Phoenix releases and internal OTP workers) |
| **Static sites** | `index.html` served via Nginx |

## Current status & limits

Fleet OS is built for developers and small teams operating hardware they control. We document limits plainly:

| Area | Status on `main` |
| --- | --- |
| **Container platforms** | `linux/amd64`, `linux/arm64`, `linux/arm/v7` |
| **macOS / Linux agents** | Cross-compiled binaries with systemd/launchd setup and semver-safe auto-upgrades |
| **Windows agent** | `amd64` build and service support implemented; runtime verification still in progress |
| **Control plane** | Stateful single-control-plane design; back up Postgres, registry data, and secrets master key |
| **Docker Desktop** | Requires named volumes; bind mounts and host networking are rejected |
| **Builder disk budget** | Monitored headroom + reserve polling (can briefly overshoot between checks) |
| **Multi-node DB failover** | Implemented with fenced promotion and opt-in auto-failover; live multi-node matrix still expanding |

See the [delegated builds handover](docs/delegated-builds-handover.md) for verification evidence and open test coverage.

## Repository layout

| Path | Description |
| --- | --- |
| [`control-plane/`](control-plane/) | Fastify API, scheduler, build orchestrator, DB lifecycle, ingress proxy |
| [`agent/`](agent/) | Go node agent, Docker reconciler, BuildKit runner, reverse tunnel, updater |
| [`cli/`](cli/) | `fleet` CLI, `fleet init` detectors, manifest validation, local snapshot packer |
| [`dashboard/`](dashboard/) | React + Vite operator console |
| [`www/`](www/) | Website and documentation site |
| [`deploy/`](deploy/) | Production Docker Compose stack and `upgrade.sh` |
| [`examples/demo-api/`](examples/demo-api/) | Minimal deployable sample service |

## Documentation

| Guide | What it covers |
| --- | --- |
| [Self-hosting](docs/self-hosting.md) | Control-plane installation, TLS, and networking |
| [Delegated builds](docs/agent-delegated-builds.md) | Builder config, source/registry credentials, disk limits |
| [Database links & migrations](docs/database-links.md) | Remote placement, checkpointed migrations, recovery |
| [`fleet.yaml` reference](docs/fleet-yaml-spec.md) | Services, databases, secrets, health checks, placement |
| [Architecture](docs/ARCHITECTURE.md) | System design, deployment lifecycle, trust boundaries |
| [CLI guide](cli/README.md) | Commands, flags, and operational workflows |
| [Updating](docs/updates.md) | Server backup/rollback, agent rollout, CLI upgrades |
| [Releasing](docs/RELEASING.md) | Versioning, cross-compilation, checksums |
| [Docs index](docs/README.md) | Complete index of guides, ADRs, and reports |

## Contributing

Try Fleet OS on hardware you own and share what worked — or where setup stopped.

- [Report a bug](https://github.com/YadurajManu/fleet-os/issues/new?template=bug_report.yml)
- [Request a feature](https://github.com/YadurajManu/fleet-os/issues/new?template=feature_request.yml)
- [Report hardware compatibility](https://github.com/YadurajManu/fleet-os/issues/new?template=hardware_support.yml)
- [Read the contributing guide](CONTRIBUTING.md)

Maintained by [Yaduraj Singh](https://github.com/YadurajManu). If Fleet OS is useful to you, star the repository or watch releases to follow progress.

## License

- `agent/`, `cli/`, and `dashboard/` are licensed under the [Apache License 2.0](LICENSE).
- `control-plane/` is licensed under the [Fleet OS Community Licence](https://fleet.plastikworld.xyz/legal/licence).
