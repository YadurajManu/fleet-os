# Changelog

## 0.33.0 — prepared, unpublished

- Added `fleet crash <service> [deployment] [--json]`, which shows why the last container died and what it printed first. `fleet logs --previous` now shows that output too, including after an automatic rollback. Requires a matching control plane and agent.
- Added Deno web app detection and Dockerfiles to `fleet init`, including `deno.json`/`deno.jsonc`, Fresh, Oak, Hono, frozen `deno.lock` cache warming and standalone `Deno.serve` entries.
- Added Bun web app detection and Dockerfiles to `fleet init`, including Hono, Elysia, frozen lockfile installs and Bun builds for Vite and Next.js.
- Added Elixir and Phoenix release builds to `fleet init`, with internal OTP workers, Phoenix asset builds and runtime secret detection. A single nested service now keeps its own build directory.
- Added PHP, Laravel and Symfony web app detection to `fleet init`, including Composer builds, Laravel Vite assets and database hints. Single-service manifests now include port 80 explicitly.
- Added managed PostgreSQL and Redis replicas, read-only private endpoints, fenced promotion, and opt-in automatic failover controls.
- Added .NET and ASP.NET Core detection to `fleet init`, including multi-stage Dockerfiles and internal worker manifests.
- Added Rails and Rack detection, Ruby version selection, and multi-stage Dockerfile generation to `fleet init`.
- Added Spring Boot detection for Maven and Gradle, including wrapper builds, Java versions, server ports, and database driver discovery.

## 0.32.0 — prepared, unpublished

- Added `fleet db replication <database> [--json]` for current PostgreSQL and Redis streaming status and downstream byte lag.

## 0.29.0 — prepared, unpublished

- Added live engine metrics, statement timing, backup alerts, scheduled snapshot retention and WAL coverage checks.
- Added PostgreSQL base backup creation with `--base`, interactive database shells and confirmed plain SQL import.
- Timestamp recovery requires a time zone and preserves sub-millisecond precision. Use a compatible 0.5.0 agent.

## 0.28.0 — prepared, unpublished

- Added database lifecycle and access commands: `fleet databases`, `fleet db create|start|stop|restart|delete|restore-deleted`, `link|unlink`, `connect`, and `exec`.
- Added encrypted database backup listing/download, standard dump export, and restore of verified PostgreSQL logical or WAL-G base backups into a separate target; named PostgreSQL PITR remains an explicit in-place operation.
- Database operations require the matching Fleet control plane and an agent that advertises the required database capabilities. Older agents keep their existing behavior and cannot run database operations.

## 0.27.1 — prepared, unpublished

- Redesigned human-readable CLI output with clearer status summaries, responsive tables, terminal-aware colors, and actionable errors.

## 0.27.0 — prepared, unpublished

- Custom Dockerfiles, named build stages, build arguments and safer context uploads.
- One-off service tasks and exact-attempt deployment attachment.
- Detailed fresh status, node rename/replacement, write-only secret copies and resilient imports.
- Clear build-secret preflight and provider model diagnostics.

Requires control plane 0.2.0, migrations 0033/0034 and agent 0.4.0 for the new protocols. Agent updates remain explicit; existing automatic-upgrade policies are preserved.

## 0.26.1

- `fleet use` lists accessible fleets and marks the active fleet when no name is supplied.
- Secret imports warn and skip empty values instead of aborting the batch.
- Deployment progress shows reconciliation failures immediately, including failures before container creation.
- `fleet logs` and `--follow` fall back to retained build/deployment output when no active container is available.
- `fleet explain` preserves failure evidence and provides actionable advice for short errors and unavailable AI providers.

The deployment diagnostics and retained-log fallbacks require the matching control-plane update. Agent 0.3.1 reports deployment-scoped errors, rejects conflicting explicit pairing tokens without changing saved credentials, and retries transient build disk measurements.

## 0.26.0

- Added `fleet quickstart` for guided sign-in, machine pairing, sample app setup, deployment, and readiness checks.

## 0.25.0

- Added `fleet updates` with the running server revision, node agent versions, this computer's CLI version, and the separate update paths. Offline agent versions are explicitly marked as last reported.
- Added `fleet nodes upgrade <name> on|off|inherit` for a one-node canary or pause, with the effective policy shown in `fleet updates`.
- Requires a control plane that reports its Git revision in `/healthz` for the server revision to be shown; older servers appear as unknown. Does not trigger a server or agent update from the CLI.

## 0.24.0

- Added `fleet domains` to manage permanent Fleet URLs, friendly aliases, and DNS-verified custom domains. `check` verifies the direct TLS certificate before a custom domain can become primary. Requires the matching control-plane migration and Caddy direct-TLS ingress.

## 0.23.0

- `fleet changes <service>` previews the exact local build snapshot, including added, modified, and removed files against the last successful release, without uploading source.
- `fleet deploy` and `fleet up` show local snapshot identity, Git context, excluded patterns, manifest comparison, and upload size. The deploy uploads the same archive it previewed.
- `fleet deployments` labels local snapshots separately from Git commits and can show a short note supplied with `--message`.
- Requires the matching control-plane source-baseline API and server-side context hashing. Older releases without hashes report that comparison is unavailable.

## 0.22.0

- `fleet apply` shows available nodes and prompts when a new pinned service needs a node; `--choose-node` can explicitly revisit the choice. The chosen pin is validated and saved to `fleet.yaml` after a successful apply.
- `fleet deploy --choose-node` lists eligible nodes for flexible services. Placement previews now reflect `--node` selections and reject ineligible targets before uploading a build context.
- Apply reports restored pins; a service with deployment history cannot silently move its persistent volume to another node.

## 0.21.1

- `fleet uninstall --force` now explains when Docker cleanup is incomplete because Docker Desktop is stopped, and gives the correct retry command instead of control-plane troubleshooting advice.

## 0.20.1

- `fleet auth login` now connects to the hosted Fleet control plane on a fresh install without asking for its URL. Saved self-hosted profiles, `FLEET_API`, and `--api` still take precedence.
- First-run help and sign-in guidance now show the one-command hosted login.

## 0.20.0

- `fleet status` now resolves the selected fleet before drawing its header, explains degraded state, hides stale resource readings, and shows OCI platform, heartbeat age, agent/runtime capabilities, affected services, recent activity, and state-aware recovery commands.
- Added focused `fleet status --nodes`, `--services`, and `--failures` views, `--since <duration>` activity filtering, and a five-second `--watch` mode.
- Status memory readings now use the Docker engine's effective capacity, matching scheduler decisions on Docker Desktop and constrained engines.

## 0.19.0

- Compact welcome and focused help; responsive descriptions/tables, color/ASCII/static-progress controls.
- Target-aware pairing with native PowerShell installer commands and exact-node heartbeat confirmation.
- PowerShell installation verifies checksums and Docker mode, preserves identity and configures a Windows Service under the Docker Desktop account.
- Deploy/up follow the requested deployment instead of treating a previous running release as success.

Requires the matching control-plane pairing and deployment-detail APIs. Native Windows service/Docker Desktop behavior requires real-machine verification; CI syntax checks alone do not establish support. See docs/cli-experience.md in the repository.
