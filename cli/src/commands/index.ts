import type { Flags } from '../args.js'
import { authCommand } from './auth.js'
import { databasesCommand } from './databases.js'
import { nodesCommand } from './nodes.js'
import { statusCommand, eventsCommand } from './status.js'
import { watchCommand } from './watch.js'
import { alertsCommand } from './alerts.js'
import { configCommand, useCommand } from './config.js'
import { diffCommand } from './diff.js'
import { timelineCommand } from './timeline.js'
import { crashCommand } from './crash.js'
import { doctorCommand } from './doctor.js'
import { updatesCommand } from './updates.js'
import { upCommand } from './up.js'
import { tuneCommand } from './tune.js'
import { fixCommand } from './fix.js'
import { openCommand } from './open.js'
import { domainsCommand } from './domains.js'
import { downCommand } from './down.js'
import { unpairCommand, agentCommand } from './unpair.js'
import { uninstallCommand } from './uninstall.js'
import { quickstartCommand } from './quickstart.js'
import { runCommand } from './run.js'
import { secretsCommand } from './secrets.js'
import { backupCommand, backupsCommand, restoreCommand } from './backups.js'
import {
  applyCommand,
  changesCommand,
  deployCommand,
  deploymentsCommand,
  initCommand,
  diagnoseCommand,
  importCommand,
  explainCommand,
  logsCommand,
  removeServiceCommand,
  restartCommand,
  rollbackCommand,
  rescheduleCommand,
  servicesCommand,
  validateCommand,
  whereCommand,
} from './services.js'

export type Command = { run(args: string[], flags: Flags): Promise<void> }

export const commands: Record<string, Command> = {
  quickstart: quickstartCommand,
  run: runCommand,
  up: upCommand,
  open: openCommand,
  domains: domainsCommand,
  domain: domainsCommand,
  down: downCommand,
  rm: removeServiceCommand,
  auth: authCommand,
  databases: databasesCommand,
  db: databasesCommand,
  config: configCommand,
  use: useCommand,
  doctor: doctorCommand,
  updates: updatesCommand,
  tune: tuneCommand,
  fix: fixCommand,
  init: initCommand,
  diagnose: diagnoseCommand,
  import: importCommand,
  explain: explainCommand,
  validate: validateCommand,
  apply: applyCommand,
  diff: diffCommand,
  status: statusCommand,
  watch: watchCommand,
  nodes: nodesCommand,
  services: servicesCommand,
  deploy: deployCommand,
  changes: changesCommand,
  where: whereCommand,
  reschedule: rescheduleCommand,
  deployments: deploymentsCommand,
  timeline: timelineCommand,
  logs: logsCommand,
  crash: crashCommand,
  restart: restartCommand,
  rollback: rollbackCommand,
  events: eventsCommand,
  alerts: alertsCommand,
  secrets: secretsCommand,
  backup: backupCommand,
  backups: backupsCommand,
  restore: restoreCommand,
  unpair: unpairCommand,
  uninstall: uninstallCommand,
  agent: agentCommand,
}
