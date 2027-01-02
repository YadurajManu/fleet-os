#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { realpathSync } from 'node:fs'
import { CliError, EXIT } from './api.js'
import { loadProfile } from './config.js'
import { c, unicode, visibleLength, glyphs, hint } from './render.js'
import { banner } from './mark.js'
import { suggest } from './suggestions.js'
import { compactWelcome, descriptionRows, operationHeader, pairingHelp } from './presentation.js'
import { setQuiet } from './ui.js'
import { commands, type Command } from './commands/index.js'
import { parseArgs, KNOWN_FLAGS, nearestFlag, type Flags } from './args.js'
import { translateFailure } from './error-translation.js'

export type { Flags }
export { parseArgs }

/**
 * Grouped by the order an operator meets them, not alphabetically: the first
 * group is a first session with the tool, read top to bottom.
 */
const GROUPS: Array<[string, Array<[string, string]>]> = [
  [
    'getting started',
    [
      ['quickstart', 'Sign in, connect a machine if needed, and deploy a sample app with guided steps'],
      ['up [service]', 'Apply and deploy local source from the current project'],
      ['init', 'Read the repository — monorepo, databases, secrets — and write a fleet.yaml'],
      ['init --ai', 'The same, then have the control plane review the draft against the repository'],
      ['init --node <name>', 'Pin discovered databases to a specific node instead of the best-scoring one'],
      ['import [file]', 'Convert a docker-compose.yml into a fleet.yaml'],
      ['config show', 'Show the saved control plane and selected fleet'],
      ['use <fleet>', 'Select the default fleet for later commands'],
      ['auth login', 'Sign in and save a secure local session'],
      ['nodes pair', 'Mint a pairing token for a new machine'],
      ['nodes upgrade <name> on|off|inherit', 'Canary or pause agent auto-upgrade on one node'],
      ['doctor', 'Check the control plane, nodes, services, ingress, and GitHub'],
      ['updates', 'Show running server revision, agent versions, and CLI update steps'],
      ['apply [file]', 'Apply a fleet.yaml to the fleet'],
      ['deploy <service>', 'Preview local changes, then build and roll out the uploaded snapshot'],
      ['changes <service>', 'Compare included local files with the last successful release; upload nothing'],
      ['explain <service>', 'Read a failed deploy and say what to do about it'],
      ['diagnose "<question>"', 'Investigate why something is wrong, and cite what it looked at'],
      ['fix <service>', 'Diagnose, propose one manifest change, deploy it, and undo it if that was worse'],
    ],
  ],
  [
    'looking around',
    [
      ['open [service]', 'Open the live service in your default browser'],
      ['domains [service]', 'List permanent, friendly, and verified custom URLs'],
      ['domains add <service> <host>', 'Add a Fleet name or show DNS proof for your domain'],
      ['domains check <service> [host]', 'Check ownership and routing DNS'],
      ['domains transfer <service> <host> <destination>', 'Move an eligible manual alias within this fleet'],
      ['domains cert <service> <host>', 'Show last TLS verification and certificate expiration'],
      ['domains retry <service> <host>', 'Retry domain verification'],
      ['domains redirect <service> <host> <301|302|307|308|off>', 'Redirect to the current primary URL'],
      ['domains primary <service> <host>', 'Choose the URL shown after deploy'],
      ['domains rm <service> <host>', 'Remove an additional URL; keep the permanent Fleet address'],
      ['status [--watch] [--all] [--verbose]', 'Live health, grouped problems, and recent activity'],
      ['status --public', 'Public platform status without signing in'],
      ['services', 'List services and where they are running'],
      ['databases list', 'List private database resources and their assigned nodes'],
      ['nodes', 'List nodes'],
      ['where <service>', 'Explain where a service would be placed, and why'],
      ['tune', 'Compare each reservation with the memory the service actually used'],
      ['deployments <service>', 'Release history with local snapshots, Git commits, nodes, and digests'],
      ['logs <service> --follow', 'Follow the latest agent-reported container tail'],
      ['crash <service> [deployment]', 'Why the last container died, and what it printed first'],
      ['events', 'Unified event timeline'],
    ],
  ],
  [
    'operating',
    [
      ['down <service>', 'Stop and tear down a service deployment'],
      ['rm <service>', 'Permanently delete a service from the fleet'],
      ['validate [file]', 'Check a fleet.yaml without applying it'],
      ['reschedule <service>', 'Force a service to move'],
      ['run <service> -- <command>', 'Run a one-off command with the service image, environment and private network'],
      ['deploy attach <service>', 'Resume watching a deployment without creating another attempt'],
      ['restart <service>', 'Replace the current release on its node'],
      ['rollback <service> [release]', 'Restore the previous or selected release'],
      ['secrets', 'List the fleet secret store'],
      ['secrets set <KEY>', 'Store a credential; the value is never echoed or logged'],
      ['secrets import [.env]', 'Store the secrets fleet.yaml declares, read from a .env file'],
      ['secrets rm <KEY>', 'Remove a stored credential'],
      ['backup <service>', "Copy a service's volume off the node holding it"],
      ['databases create <project> <name>', 'Create a private Postgres or Redis database'],
      ['db list', 'Short form for listing databases'],
      ['db link <database> <service>', 'Inject a private database URL into a project service'],
      ['db migrations <database>', 'View sanitized migration events and restore points'],
      ['db maintenance <database>', 'Inspect restore drills and credential rotation'],
      ['db drill <database> [DAYS|off]', 'Verify recovery now or set a recurring restore drill'],
      ['db rotate <database> --confirm NAME', 'Rotate application and read-only credentials'],
      ['db migrate <database> <service> --tool prisma|drizzle|custom|off', 'Configure a pre-deploy PostgreSQL migration. Pass custom arguments after --'],
      ['db unlink <database> <service>', 'Remove a database link from a project service'],
      ['db connect <database>', 'Forward a local TCP port to a running private database'],
      ['db exec <database>', 'Run a Redis command or Postgres SQL through the private tunnel'],
      ['db targets <project>', 'List project backup targets without revealing credentials'],
      ['db retention <database> [DAYS|off]', 'Inspect or set scheduled snapshot retention with --confirm NAME'],
      ['db replication <database>', 'Show replication role, streaming status and lag'],
      ['db replica list <primary>', 'List managed replicas and their read-only endpoints'],
      ['db replica add <primary> <name>', 'Create a cross-node PostgreSQL or Redis replica'],
      ['db replica endpoint <primary>', 'Show the private read-only replica endpoint'],
      ['db replica failover <primary> on|off', 'Enable or disable fenced automatic failover'],
      ['db replica promote <primary> <replica-id> --confirm NAME', 'Fence the primary and promote its replica'],
      ['db replica remove <primary> <replica-id> --confirm NAME', 'Remove a managed replica'],
      ['db metrics <database>', 'Read current engine statistics'],
      ['db slow <database>', 'Show PostgreSQL statement timings by query ID'],
      ['db alerts <database>', 'Check engine and backup alerts'],
      ['db shell <database>', 'Open a PostgreSQL session or Redis command prompt'],
      ['db import <database> <file>', 'Apply a plain SQL file to PostgreSQL with --confirm NAME'],
      ['db backup-health <database>', 'Check backup freshness and failures'],
      ['db wal-coverage <database> <backup-id>', 'Inspect PostgreSQL archive continuity'],
      ['db backup <database> [--base]', 'Create an encrypted backup or a PostgreSQL base for recovery'],
      [
        'db backups <database>',
        'List database backup manifests and verification state',
      ],
      [
        'db dump <database> <file>',
        'Export a portable Postgres archive or Redis RDB',
      ],
      ['db delete <database> --backup <id> --confirm <name>', 'Delete after a verified final backup and retain data for seven days'],
      ['db restore-deleted <database>', 'Recover a soft-deleted database during its grace period'],
      ['db target add <project> <name>', 'Configure an encrypted S3-compatible backup target'],
      ['db target assign|test|remove <project> …', 'Assign, verify, or remove a project backup target'],
      ['databases start|stop|restart <project> <database-id>', 'Operate a managed database and follow its durable operation'],
      ['backups <service>', 'List backups, newest first'],
      ['restore <service> [id]', 'Write a backup back into the volume; service must be stopped'],
      ['nodes cordon <name>', 'Stop scheduling new work onto a node'],
      ['nodes uncordon <name>', 'Allow scheduling again'],
      ['nodes rm <name>', 'Revoke and remove a node'],
      ['unpair', 'Remove this machine from its fleet, run on the machine'],
      ['uninstall', 'Remove the agent, Fleet containers, and local state from this machine'],
      ['alerts', 'List, add, and test alert rules'],
      ['auth login|logout|whoami', 'Sign in to a control plane'],
      ['auth forgot|reset', 'Recover an account you are locked out of'],
    ],
  ],
]

const OPTIONS: Array<[string, string]> = [
  ['--fleet <id>', 'Operate on a specific fleet'],
  // Documented because it silently did nothing on `up` and `deploy` for a long
  // time, and a flag that validates but is ignored is worse than one that errors.
  ['--node <name>', 'Deploy onto this node, or say why the service cannot go there'],
  ['--choose-node', 'Choose a node for new pinned services when applying a manifest'],
  // Needed since a service became (fleet, project, name): two projects may
  // both have a "backend", and picking the first match silently acts on
  // somebody else's.
  ['--project <name>', 'Disambiguate when two projects have a service of the same name'],
  ['--role <app|readonly>', 'Choose the database credentials used by db link or db exec'],
  ['--port <number>', 'Choose the local port for db connect (default: 15432)'],
  ['-c <SQL>', 'Run one Postgres statement with db exec'],
  ['-f <file>', 'Run a Postgres SQL file with db exec'],
  ['--api <url>', 'Control plane URL (default: hosted Fleet, or saved profile)'],
  ['--json', 'Machine-readable output on stdout'],
  ['--plan, --dry-run', 'Show the deploy placement plan without changing anything'],
  ['--yes', 'Skip the interactive deploy confirmation'],
  ['--purge-data, --stop-docker', 'Uninstall: also delete Fleet volumes or stop an idle Docker engine'],
  ['--verbose', 'Show connection, disk availability and last reported runtime errors'],
  ['--replace <node>', 'Pair a stopped replacement machine using its existing node identity'],
  ['--from-service <name>', 'Copy a secret from this service scope'],
  ['--from-fleet <id>', 'Copy from an authorized source fleet; --fleet selects the destination'],
  ['--as <PREFIX|KEY>', 'Choose a database env prefix or secret destination key'],
  ['--no-wait', 'Return once scheduled, without following the rollout'],
  ['--message <text>', 'Attach a short note to a local snapshot release'],
  ['--watch', 'Refresh fleet status every two seconds; requires a terminal'],
  ['--all', 'Show up to 200 recent fleet events in status'],
  ['--nodes, --services, --failures', 'Focus fleet status on one operational view'],
  ['--since <30m|24h|7d>', 'Limit status activity to a recent time window'],
  ['--color auto|always|never', 'Control colors; NO_COLOR always disables color'],
  ['--no-color', 'Disable colors and terminal hyperlinks'],
  ['--no-animation', 'Use static progress lines'],
  ['--ascii', 'Use symbols supported by basic terminals'],
  ['-h, --help', 'Show help'],
]

// One column width across every group, so the glosses form a single edge down
// the page rather than stepping in and out per section.
const definitions = (rows: Array<[string, string]>): string =>
  descriptionRows(rows)

export function welcomeBox(): string {
  if ((process.stdout.columns || 80) < 70) return `First time? Start here:\n${descriptionRows([
    ['fleet quickstart', 'Sign in, pair, and deploy a sample app'],
  ])}\nDocs: https://fleet.plastikworld.xyz/#/docs`
  const tl = unicode ? '┌' : '+'
  const tr = unicode ? '┐' : '+'
  const bl = unicode ? '└' : '+'
  const br = unicode ? '┘' : '+'
  const h = unicode ? '─' : '-'
  const v = unicode ? '│' : '|'

  const lines = [
    '',
    c.bold('First time? Start here:'),
    '',
    `${c.bold(c.signal('1.'))} fleet quickstart`,
    `${c.dim('   guided sign-in, pairing, and sample deploy')}`,
    '',
    `Docs: ${c.dim('https://fleet.plastikworld.xyz/#/docs')}`,
    '',
  ]

  const contentWidth = Math.max(...lines.map((l) => visibleLength(l)), 49)
  const innerWidth = contentWidth + 4 // 2 spaces padding on left, at least 2 on right

  const top = `  ${c.signal(tl + h.repeat(innerWidth) + tr)}`
  const bottom = `  ${c.signal(bl + h.repeat(innerWidth) + br)}`
  const vBorder = c.signal(v)

  const formattedLines = lines.map((line) => {
    const pad = ' '.repeat(Math.max(0, innerWidth - visibleLength(line) - 2))
    return `  ${vBorder}  ${line}${pad}${vBorder}`
  })

  return [top, ...formattedLines, bottom].join('\n')
}

export const usage = (showWelcome = false): string =>
  [
    (process.stdout.columns || 80) < 70 ? `${c.signal(unicode ? '○─●─○' : 'o-@-o')} FLEET` : banner('deploy to hardware you own'),
    '',
    `${c.dim('usage')}  fleet <command> [options]`,
    ...GROUPS.flatMap(([title, rows]) => ['', c.bold(title), definitions(rows)]),
    '',
    c.bold('options'),
    definitions(OPTIONS),
    '',
    c.dim('exit codes  0 ok · 1 failure · 2 usage · 3 no eligible node · 4 health check failed'),
    ...(showWelcome ? ['', welcomeBox()] : []),
    '',
  ].join('\n')

async function version(): Promise<string> {
  const { readFile } = await import('node:fs/promises')
  const path = new URL('../package.json', import.meta.url)
  const pkg = JSON.parse(await readFile(path, 'utf8')) as { version?: string }
  return pkg.version ?? '0.0.0'
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const [name, ...rest] = positional
  setQuiet(Boolean(flags.json))

  if (flags.version || flags.v) {
    console.log(await version())
    process.exit(EXIT.ok)
  }

  const profile = await loadProfile()
  const isFirstRun = !profile.api && !profile.accessToken

  if (!name || flags.help || flags.h) {
    if (name === 'nodes' && rest[0] === 'pair') console.log(pairingHelp())
    else if (name && (flags.help || flags.h)) {
      const rows = GROUPS.flatMap(([, entries]) => entries).filter(([command]) => command.split(/[ \[]/)[0] === name)
      console.log(rows.length ? `${operationHeader('help', name)}\n${definitions(rows)}\n\n${definitions(OPTIONS)}` : usage(isFirstRun))
    } else console.log(!name && !flags.help && !flags.h ? compactWelcome() : usage(isFirstRun))
    // A bare `fleet` is someone asking what this is, not a malformed command.
    process.exit(EXIT.ok)
  }

  // A flag this build does not know is refused, not ignored. Checked after
  // --help so `fleet --oops --help` still explains itself.
  for (const flag of Object.keys(flags)) {
    if (KNOWN_FLAGS.has(flag)) continue
    const near = nearestFlag(flag)
    console.error(
      `${c.red('unknown option')} "--${flag}"` +
        (near ? `\n  did you mean: --${near}?` : '') +
        `\n  ${c.dim('if it is a newer flag, upgrade: npm i -g @yadurajfleetos/cli@latest')}`
    )
    process.exit(EXIT.usage)
  }

  const command: Command | undefined = commands[name]
  if (!command) {
    const near = Object.keys(commands).filter((k) => k.startsWith(name[0] ?? ''))
    console.error(
      `${c.red('unknown command')} "${name}"` + (near.length ? `\n  did you mean: ${near.join(', ')}?` : '')
    )
    process.exit(EXIT.usage)
  }

  if (flags.color && !['auto', 'always', 'never'].includes(String(flags.color))) throw new CliError('--color must be auto, always or never.', EXIT.usage)
  // Status resolves and verifies the fleet before drawing its own header. A
  // profile without a cached fleet name used to print "no fleet selected"
  // immediately above a successfully loaded fleet.
  if (!flags.json && name !== 'status') process.stderr.write(operationHeader(profile.fleetName || profile.fleetId || 'no fleet selected', name))
  await command.run(rest, flags)
}

/**
 * Only run when invoked as a command. Importing the entrypoint — from a test,
 * or another tool — must not execute it.
 */
const invokedDirectly =
  process.argv[1] !== undefined &&
  // npm link exposes the bin as a symlink. ESM resolves this module to its
  // real path, whereas argv retains the symlink, so compare canonical paths.
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href

if (invokedDirectly) {
  main().catch(onError)
}

function onError(err: unknown) {
  const title = c.red(`${glyphs.fail} command failed`)
  if (err instanceof CliError) {
    console.error(`${title}\n  ${translateFailure(err.message)}`)
    let fullDetail = err.message
    if (err.detail) {
      const lines = Array.isArray(err.detail) ? err.detail : [err.detail]
      for (const line of lines) {
        const text =
          typeof line === 'string'
            ? line
            : `${(line as { path?: string }).path ?? ''} ${(line as { message?: string }).message ?? JSON.stringify(line)}`
        console.error(`  ${text}`)
        fullDetail += ' ' + text
      }
    }
    const hints = suggest(fullDetail)
    console.error(hint(hints?.[0] ?? (err.exitCode === EXIT.usage ? 'fleet --help' : 'fleet doctor')))
    process.exit(err.exitCode)
  }
  const msg = err instanceof Error ? err.message : String(err)
  console.error(`${title}\n  ${translateFailure(msg)}`)
  const hints = suggest(msg)
  console.error(hint(hints?.[0] ?? 'fleet doctor'))
  process.exit(EXIT.failure)
}
