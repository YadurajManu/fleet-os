import { chat } from './provider.js'
import { parseDocument } from 'yaml'
import { firstObject, snippet } from './json.js'
import { parseManifest, ManifestError } from '../manifest/parse.js'
import { applyEdits, parseEdits, type Edit } from './edits.js'
import { nodes, services } from '../db/schema.js'
import { eq } from 'drizzle-orm'
import type { AppContext } from '../api/context.js'

/**
 * A second opinion on a generated fleet.yaml.
 *
 * `fleet init` reads a repository with rules: workspace globs, dependency
 * lists, conventional directory names. Those are exact where they apply and
 * silent where they do not, and real repositories are mostly the second case —
 * a Vite app beside an Express server beside an admin panel, three package
 * managers, a Dockerfile that already knows the answer. The rules produced a
 * draft that named a source directory as a service and missed that two of the
 * three needed no health check at all.
 *
 * So the model does not write the manifest. It is handed the draft and the
 * evidence the rules read, and asked what is wrong with it. That ordering
 * matters: a model generating from scratch invents plausible ports and health
 * paths, and a plausible wrong port is exactly the failure that takes an hour
 * to find. Correcting a draft against evidence is a smaller, checkable job.
 *
 * Whatever comes back is parsed by the same parser the control plane applies
 * with. A manifest the system would reject never reaches the user, and the
 * draft is returned instead — so the worst case is the deterministic answer
 * everybody was getting anyway.
 */

/** Default when AI_DAILY_LIMIT is not set. The operator pays; they choose. */
export const DAILY_LIMIT = 20

/**
 * Something the evidence cannot settle, offered as a choice.
 *
 * The rules say never guess. That leaves real gaps — which service the public
 * URL belongs to, whether a worker should be pinned — that a person answers in
 * seconds and a model can only invent. Asking is the honest form of not
 * knowing, and it is why these come back as options rather than as decisions
 * already made.
 */
export type Question = {
  id: string
  ask: string
  why: string
  options: Array<{ value: string; label: string }>
}

export type AssistOutcome =
  | {
      status: 'ok'
      manifest: string
      notes: string[]
      questions: Question[]
      changed: boolean
      model: string
      usage: { used: number; limit: number }
    }
  | { status: 'disabled'; reason: string }
  | { status: 'rate_limited'; limit: number; resetsInSec: number }
  | { status: 'kept_draft'; reason: string }

const limitKey = (userId: string) => `ai:manifest:${userId}:${new Date().toISOString().slice(0, 10)}`

function secondsUntilUtcMidnight(): number {
  const now = new Date()
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  return Math.max(1, Math.round((midnight - now.getTime()) / 1000))
}

/**
 * The rules the draft was built from, restated for the model.
 *
 * Every prohibition here is a bug this project actually shipped. The health
 * path one cost an hour: a guessed `/` against an API with a global prefix
 * fails every probe for ever, and the deploy sits at "deploying" while the
 * service serves traffic correctly. Left to its own instincts a model writes
 * exactly that guess, because it looks like every other manifest it has read.
 */
const SYSTEM = `You correct a generated fleet.yaml for Fleet OS. You are given a draft and evidence read from the repository.

Return JSON only:
{"manifest": "<the corrected fleet.yaml>",
 "notes": ["<one line per change, saying what evidence justified it>"],
 "questions": [{"id": "<short-slug>", "ask": "<one question>", "why": "<why the evidence cannot settle it>", "options": [{"value": "<exact value to use>", "label": "<what it means>"}]}]}

Questions are for what the evidence genuinely cannot settle and a person answers in seconds: which service the public URL belongs to, whether a background worker should be pinned, which of two ports is the one that serves traffic. Ask at most three, each with two to four concrete options. Ask nothing you could have read from the evidence, and never ask for a value you should have refused to guess — put that in the manifest as an omission instead. If the evidence settles everything, return an empty list.

Rules, in order of importance:

1. Use only what the evidence shows. If the evidence does not say, leave the draft alone. Never infer a port, a path or a dependency from what projects of this kind usually do.

2. Never invent a health check. Only write "health: { path: X }" when the evidence shows a route serving X — a router line, an Express/Fastify/Nest route, a static index.html at the root. An API behind a global prefix does NOT serve "/". When in doubt omit the health block entirely: with none, container state decides and the service comes up, whereas a wrong path fails every probe for ever and the deploy never completes.

3. Always write container_port for every service, and take it from evidence: an EXPOSE line, a listen() call, a PORT default, a framework's documented default. Omitting it does not mean 80 — an unset port becomes 8080 on the node.

4. A directory that is part of a project is not a service. src, public, static, assets, test, tests, migrations, dist, build are never services. A repository's root can be a service; its own source directory cannot be a second one.

5. Databases only when a driver appears in a dependency list (pg, mongoose, redis, mysql2, prisma...). "uses:" names databases only, never other services.

5c. A database's name is the hostname the services using it will resolve, so it must be the name they already use. Read the entry point for it: Redis(host="redis"), createClient({ url: "redis://cache:6379" }), a DATABASE_URL of postgres://user:pass@db:5432/app, an env default of MONGO_HOST. Name the database that. A name taken from a compose file is a label somebody chose; a name in the source is a fact the program will act on at runtime, and where the two differ the program wins — the lookup fails and the service runs, unreachable, reporting itself unhealthy for ever. If the source instead reads the host from an environment variable, any name will do: set env on the service using it, to whatever you called the database.

5b. Never replace a service's "build:" with an "image:". Source lives in the repository, not in a public image. A compose file may well say "image: nginx:alpine" and mount ./frontend into it — that mount is a host directory, it cannot exist on a node, and the same image there serves its own welcome page instead of the site. A service whose content comes from the repo must be built.

5a. "node:" names a physical machine in the fleet. It is the one field no evidence in a repository can settle — a compose service called "mongo" is not a machine. You are told below which nodes exist; use one of those names or leave the draft's value exactly as it is. Never invent one.

6. Keep service names kebab-case, and keep any part of the draft you have no evidence to change.

Write nothing outside the JSON.`

/**
 * The per-service prompt.
 *
 * Narrower than the whole-manifest one in the way that matters: it is shown
 * one service and asked what is wrong with that service, so it cannot damage
 * a service it was never given — and it returns edits, so it cannot damage
 * the one it was given by rewriting it badly.
 */
const SERVICE_SYSTEM = `You review one service in a Fleet OS manifest against evidence from its directory.

Return JSON only:
{"edits": [{"service": "<name>", "field": "<field>", "value": <value or null>, "why": "<the evidence that justifies it>"}],
 "questions": [{"id": "<slug>", "ask": "<one question>", "why": "<why the evidence cannot settle it>", "options": [{"value": "<value>", "label": "<meaning>"}]}]}

You may edit only: container_port, health, resources, placement, replicas, env, command. A null value removes the field.

Rules:

1. Use only what the evidence shows. If it does not say, change nothing. Never infer a port or a path from what projects of this kind usually do.

2. Never invent a health check. Only set "health" when the evidence shows a route serving that path — an Express/Fastify/Nest route, a static index.html at the root. An API behind a global prefix does NOT serve "/". Where the draft has a health check the evidence does not support, remove it with a null value: no check means container state decides and the service comes up, whereas a wrong path fails every probe for ever.

3. container_port comes from evidence: an EXPOSE line, a listen() call, a PORT default. Never from habit.

4. You cannot change node, build, image, uses or volume. Those name machines, source and data, and no repository can settle them. Do not ask about them either.

4b. You may rename a service or a database, and it is sometimes the whole fix. A database's name is the hostname other services resolve, so if the source connects to "redis" and the draft calls that database "cache", every request fails while the container runs and reports unhealthy. Propose {"field": "name", "value": "redis"} and the references follow automatically. It is refused for anything already holding data in this fleet, because a rename there points a service at a new volume — so propose it and let the refusal decide, rather than deciding for yourself.

5. Return an empty edits list when the draft is already right. That is the common answer and a good one.

Write nothing outside the JSON.`


/**
 * The databases a service declares it uses.
 *
 * A per-service review is told to review one service and shown that service's
 * directory, so nothing ever puts a database in front of it — and a database's
 * name is precisely the thing a service's own source proves wrong. Reviewing
 * the fixture that this was built for, it renamed the service and left a Redis
 * called "cache" beside source connecting to "redis", which is the failure the
 * whole rename rule exists to prevent.
 *
 * Read from the draft rather than passed in, so the CLI does not have to know
 * that the review cares.
 */
function usesOf(draft: string, service: string): string[] {
  try {
    const list = parseDocument(draft).getIn(['services', service, 'uses'])
    const items = (list as { items?: Array<{ value?: unknown }> })?.items
    if (!Array.isArray(items)) return []
    return items.map((i) => String(i.value)).filter(Boolean)
  } catch {
    // A draft that will not parse is the caller's problem, not this one's.
    return []
  }
}

/**
 * The discovered plan, as lines for the prompt.
 *
 * Stated as settled facts rather than as a manifest to interpret. The
 * distinction matters: a model shown YAML treats every line as a proposal it
 * may improve, and the fields listed here are ones deterministic code already
 * decided and will re-check afterwards regardless of what comes back.
 *
 * Secret NAMES are included because knowing a service needs DATABASE_URL is
 * evidence about its shape. No value is ever sent — the CLI never reads one,
 * and the endpoint's schema refuses anything but names.
 */
function planFacts(plan: NonNullable<Parameters<typeof assistManifest>[1]['plan']>): string {
  const lines = [`Project: ${plan.project}`, '', 'Already established by deterministic discovery:']
  for (const e of plan.entries) {
    const bits = [`${e.name} — ${e.kind}, ${e.what}, ${e.ramMb}Mi, ${e.placement}`]
    if (e.node) bits.push(`pinned to node "${e.node}" (chosen by the CLI; do not change it)`)
    if (e.dependsOn.length) bits.push(`uses ${e.dependsOn.join(', ')}`)
    if (e.persistent) bits.push('holds data')
    if (e.internal) bits.push('internal service with no public hostname; keep it internal')
    lines.push(`  - ${bits.join('; ')}`)
  }
  if (plan.secrets.length) {
    lines.push('', `Secrets these services require, by name: ${plan.secrets.join(', ')}`)
  }
  lines.push(
    '',
    'These came from reading the repository, not from guessing. Correct one only where',
    'the evidence below contradicts it, and say what contradicted it.'
  )
  return lines.join('\n')
}

/**
 * The questions block, shared by both reviews.
 *
 * Constrained so an option cannot arrive as a bare string. A model that writes
 * `"options": ["web", "api"]` has produced something the dashboard renders as
 * two empty buttons, and the filter in `parseReply` drops the whole question
 * rather than guessing at a label.
 */
const QUESTIONS = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      ask: { type: 'string' },
      why: { type: 'string' },
      options: {
        type: 'array',
        items: {
          type: 'object',
          properties: { value: { type: 'string' }, label: { type: 'string' } },
          required: ['value', 'label'],
        },
      },
    },
    required: ['id', 'ask', 'why', 'options'],
  },
}

type Schema = { name: string; schema: Record<string, unknown> }

/**
 * What a per-service review may return.
 *
 * The prompt has ended with "Write nothing outside the JSON" since this was
 * written, and a free Nemotron answered with two objects in a row anyway —
 * every service in the draft failed to parse, and the review kept the draft
 * without a single edit. `provider.ts` records the same lesson from the
 * investigation loop: a prompt asks, a schema decides. This is the review
 * catching up.
 *
 * `value` is deliberately absent, as it is in the loop's schema: it is any
 * scalar or null, which not every validator expresses, and `parseEdits` checks
 * the type regardless. Nothing here sets `additionalProperties: false`, so
 * leaving it out permits it rather than forbidding it.
 */
const EDITS_SCHEMA: Schema = {
  name: 'service_review',
  schema: {
    type: 'object',
    properties: {
      edits: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            service: { type: 'string' },
            field: { type: 'string' },
            // Present but untyped. Leaving it out entirely — the loop's schema
            // does, and it was copied from there — showed the model an edit
            // shape with no value in it while the prompt asked for one, and a
            // schema and a prompt that disagree is a worse instruction than
            // either alone. A description-only subschema accepts any scalar or
            // null without asking a validator to express that union.
            value: {
              description:
                'The new value: a string, number, boolean, or null to remove the field.',
            },
            why: { type: 'string' },
          },
          required: ['service', 'field', 'why'],
        },
      },
      questions: QUESTIONS,
    },
    required: ['edits'],
  },
}

/** What a whole-manifest review may return. */
const REVIEW_SCHEMA: Schema = {
  name: 'manifest_review',
  schema: {
    type: 'object',
    properties: {
      manifest: { type: 'string' },
      notes: { type: 'array', items: { type: 'string' } },
      questions: QUESTIONS,
    },
    required: ['manifest'],
  },
}

/** Pull the object out of a reply that may be fenced or padded with prose. */
function parseReply(content: string): { manifest: string; notes: string[]; questions: Question[] } {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/)
  const raw = (fenced?.[1] ?? content).trim()
  // Brace-matched, not first-`{`-to-last-`}`. A free model answered this review
  // with two objects in a row, and the naive span swallowed both into something
  // that parsed as neither — "Unexpected non-whitespace character after JSON at
  // position 36", with the whole usable answer sitting in the first 36.
  const object = firstObject(raw)
  if (!object) throw new Error(`the model did not return JSON — it replied: ${snippet(raw)}`)

  const parsed = JSON.parse(object) as {
    manifest?: unknown
    notes?: unknown
    questions?: unknown
  }
  const manifest = typeof parsed.manifest === 'string' ? parsed.manifest.trim() : ''
  if (!manifest) throw new Error('the model returned no manifest')

  const notes = Array.isArray(parsed.notes)
    ? parsed.notes.filter((n): n is string => typeof n === 'string' && n.trim().length > 0).slice(0, 12)
    : []

  // A malformed question is dropped rather than failing the whole review: the
  // manifest is the answer, and questions are an extra.
  const questions: Question[] = Array.isArray(parsed.questions)
    ? (parsed.questions as unknown[])
        .filter((q): q is Question => {
          const c = q as Partial<Question>
          return (
            typeof c?.id === 'string' &&
            typeof c?.ask === 'string' &&
            Array.isArray(c?.options) &&
            c!.options!.length > 1 &&
            c!.options!.every((o) => typeof o?.value === 'string' && typeof o?.label === 'string')
          )
        })
        .slice(0, 3)
    : []

  return { manifest, notes, questions }
}

/**
 * Whether a provider refused because the request was too big.
 *
 * Every provider says it differently and none of them say it in a field, so
 * this reads the message. Worth doing: the response is to send less, which is
 * something we can actually do, unlike almost every other provider error.
 */
function tooLarge(message: string): boolean {
  return /too large|context length|maximum context|tokens per minute|reduce your message|413/i.test(
    message
  )
}

/**
 * The evidence, cut down for a second attempt.
 *
 * Keeps the head of each section rather than dropping whole sections: a
 * service described by the first fifteen lines of its package.json is still
 * described, whereas a service dropped entirely is invisible and the review
 * will confidently say nothing about it.
 */
function trimMap(map: string): string {
  return map
    .split(/\n(?=## )/)
    .map((section) => {
      const lines = section.split('\n')
      if (lines.length <= 12) return section
      return [...lines.slice(0, 12), '…'].join('\n')
    })
    .join('\n')
}

/** Ignoring whitespace, so a reformat is not reported as a change. */
const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

export async function assistManifest(
  ctx: AppContext,
  opts: {
    userId: string
    /** Whose nodes the manifest may name. */
    fleetId: string
    draft: string
    repoMap: string
    /** Answers to a previous round's questions, as id -> chosen value. */
    answers?: Record<string, string>
    /**
     * Evidence per service, when the caller can split it.
     *
     * Present: one pass per service, each seeing only its own directory, so
     * depth does not have to be traded against fitting a token budget. Absent:
     * the whole map in one pass, which is what an older CLI sends.
     */
    parts?: Array<{ service: string; map: string }>
    /**
     * What deterministic discovery already settled, from the CLI.
     *
     * Absent from an older CLI, which is why nothing here is required: the
     * review still works from the draft alone, it simply has to re-derive what
     * this states outright.
     */
    plan?: {
      project: string
      entries: Array<{
        name: string
        kind: 'service' | 'database'
        what: string
        ramMb: number
        placement: 'flexible' | 'pinned'
        node?: string
        dependsOn: string[]
        persistent: boolean
        internal: boolean
      }>
      secrets: string[]
    }
  },
  fetchImpl: typeof fetch = fetch
): Promise<AssistOutcome> {
  const { AI_API_KEY: apiKey, AI_BASE_URL: baseUrl, AI_MODEL: model } = ctx.config
  if (!apiKey) {
    return {
      status: 'disabled',
      reason: 'No AI provider is configured on this control plane.',
    }
  }

  // The draft has to survive whatever happens next, so it is validated first.
  // If the deterministic answer is already invalid there is a bug in `init`,
  // and quietly asking a model to paper over it would hide that.
  let draftParsed: ReturnType<typeof parseManifest>
  try {
    draftParsed = parseManifest(opts.draft)
  } catch (err) {
    return {
      status: 'kept_draft',
      reason:
        err instanceof ManifestError
          ? `The generated draft is not valid: ${err.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`
          : 'The generated draft is not valid.',
    }
  }

  // The node names this fleet actually has, so the model can choose correctly
  // rather than guessing — and so a guess can be caught below.
  const fleetNodes = await ctx.db
    .select({ name: nodes.name })
    .from(nodes)
    .where(eq(nodes.fleetId, opts.fleetId))
  const nodeNames = fleetNodes.map((n) => n.name)

  const key = limitKey(opts.userId)
  const used = await ctx.redis.incr(key)
  if (used === 1) await ctx.redis.expire(key, secondsUntilUtcMidnight())
  const limit = ctx.config.AI_DAILY_LIMIT ?? DAILY_LIMIT
  if (used > limit) {
    return { status: 'rate_limited', limit, resetsInSec: secondsUntilUtcMidnight() }
  }

  const refund = async () => {
    await ctx.redis.decr(key).catch(() => {})
  }

  // One pass per service when the caller split the evidence.
  //
  // The whole-repository pass has to fit everything into one request, and on a
  // seven-service project that meant trimming the map 44% — after which a
  // review that had made six corrections made none. Per service, each request
  // carries one directory at full depth, so a large repository gets a better
  // review rather than a thinner one.
  //
  // It costs one allowance, not one per service: the user asked for a review,
  // and how many requests that takes is an implementation detail they did not
  // choose.
  if (opts.parts?.length) {
    const edits: Edit[] = []
    const notes: string[] = []
    const questions: Question[] = []
    let asked = 0
    let failures = 0
    /** Why the first service failed, so a total failure can say something. */
    let firstFailure = ''

    for (const part of opts.parts) {
      try {
        const { content } = await chat(
          { apiKey, baseUrl, model },
          [
            { role: 'system', content: SERVICE_SYSTEM },
            {
              role: 'user',
              content: [
                ...(opts.plan ? [planFacts(opts.plan)] : []),
                `The manifest:\n\n${opts.draft}`,
                `Review the service "${part.service}". Evidence from its directory:\n\n${part.map}`,
                // Named explicitly, because "review this service" reads as a
                // boundary and a database is the one thing outside it that
                // this service's own source can prove wrong.
                (() => {
                  const uses = usesOf(opts.draft, part.service)
                  return uses.length
                    ? `"${part.service}" uses these databases: ${uses.join(', ')}. They are in scope for this review. Their names are the hostnames this service will resolve, so if the evidence above shows it connecting to a different hostname, propose a rename of the database — {"service": "<database name>", "field": "name", "value": "<the hostname in the source>"} — rather than leaving a service that runs and cannot reach its data.`
                    : ''
                })(),
                opts.answers && Object.keys(opts.answers).length
                  ? `Already answered; treat as settled:\n${Object.entries(opts.answers)
                      .map(([id, value]) => `  ${id}: ${value}`)
                      .join('\n')}`
                  : '',
              ]
                .filter(Boolean)
                .join('\n\n'),
            },
          ],
          { maxTokens: 1200, schema: EDITS_SCHEMA, noReasoning: true },
          fetchImpl
        )
        const out = parseEdits(content)
        asked++
        // A pass may only edit the service it was shown. Anything else is a
        // pass reaching outside its evidence, which is the whole reason for
        // splitting them up.
        edits.push(...out.edits.filter((e) => e.service === part.service))
        questions.push(...(out.questions as Question[]))
      } catch (err) {
        // One service failing is not the review failing. The rest still have
        // something to say, and reporting nothing because the fourth of seven
        // timed out would waste the six that worked.
        //
        // But the reason is kept. Swallowing it entirely meant that when every
        // service failed the answer was "No service could be reviewed" and
        // nothing else — a report with no way to act on it, which is the same
        // defect as a diagnosis that says "This operation was aborted".
        failures++
        if (!firstFailure) firstFailure = err instanceof Error ? err.message : String(err)
      }
    }

    if (!asked) {
      await refund()
      return {
        status: 'kept_draft',
        reason: firstFailure
          ? `No service could be reviewed: ${firstFailure}`
          : 'No service could be reviewed.',
      }
    }

    // What a rename would cost, asked of the fleet rather than assumed.
    //
    // A service that has never been deployed, or one carrying no volume, has
    // nothing to lose by being renamed. One holding a database's data has
    // everything to lose. The database knows which is which.
    const deployed = await ctx.db
      .select({ name: services.name, volume: services.persistentVolume })
      .from(services)
      .where(eq(services.fleetId, opts.fleetId))
    const holdsData = new Set(deployed.filter((s) => s.volume).map((s) => s.name))

    const result = applyEdits(opts.draft, edits, holdsData)
    for (const e of result.applied) notes.push(`${e.service}: ${e.why}`)
    for (const r of result.refused) {
      notes.push(`${r.edit.service}: declined to change ${r.edit.field} — ${r.reason}`)
    }
    if (failures) notes.push(`${failures} service(s) could not be reviewed and were left as generated.`)

    // The merged result still has to survive the parser, and the guards that
    // apply to the manifest as a whole rather than to one service.
    try {
      parseManifest(result.manifest)
    } catch (err) {
      await refund()
      return {
        status: 'kept_draft',
        reason:
          err instanceof ManifestError
            ? `The edits produced an invalid manifest: ${err.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`
            : 'The edits produced a manifest that could not be parsed.',
      }
    }

    return {
      status: 'ok',
      manifest: result.manifest,
      notes,
      questions: questions.slice(0, 3),
      changed: result.applied.length > 0,
      model,
      usage: { used, limit },
    }
  }

  let reply: { manifest: string; notes: string[]; questions: Question[] }
  const ask = async (map: string) =>
    chat(
      { apiKey, baseUrl, model },
      [
        { role: 'system', content: SYSTEM },
        {
          role: 'user',
          content: [
            // Facts first, then the draft. The order is the message: what is
            // settled, then the file that encodes it, then the evidence that
            // may contradict either.
            ...(opts.plan ? [planFacts(opts.plan)] : []),
            `Draft fleet.yaml:\n\n${opts.draft}`,
            `Evidence from the repository:\n\n${map}`,
            // Answered questions are settled facts, not suggestions. Asking
            // the same thing twice would make the prompt feel broken.
            nodeNames.length
              ? `Nodes in this fleet, the only valid values for "node:": ${nodeNames.join(', ')}`
              : 'This fleet has no nodes yet; leave any "node:" value exactly as the draft has it.',
            opts.answers && Object.keys(opts.answers).length
              ? `The user has answered these; treat them as evidence and ask nothing further about them:\n${Object.entries(
                  opts.answers
                )
                  .map(([id, value]) => `  ${id}: ${value}`)
                  .join('\n')}`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ],
      // Larger than the explainer's: the answer contains a whole manifest, and
      // a reasoning model spends part of this budget before writing any of it.
      { maxTokens: 3000, schema: REVIEW_SCHEMA, noReasoning: true },
      fetchImpl
    )

  try {
    let content: string
    try {
      content = (await ask(opts.repoMap)).content
    } catch (err) {
      // One retry, with less. A repository large enough to overflow a model's
      // limit is exactly the kind the review is most useful on, and refusing
      // it outright leaves the biggest projects with the least help. Only for
      // being too large: retrying a bad key or a WAF page would just spend the
      // same time to fail identically.
      const message = err instanceof Error ? err.message : ''
      if (!tooLarge(message)) throw err
      content = (await ask(trimMap(opts.repoMap))).content
    }
    reply = parseReply(content)
  } catch (err) {
    await refund()
    return {
      status: 'kept_draft',
      reason: err instanceof Error ? err.message : 'The provider call failed.',
    }
  }

  // The guardrail. Whatever the model produced has to survive the parser the
  // control plane applies with, or the user never sees it.
  try {
    const suggested = parseManifest(reply.manifest)

    // And it must not have invented a machine.
    //
    // Told to correct a draft against a repository, a model changed
    // `node: CHANGE_ME` to `node: mongo` because the compose file had a
    // service by that name. It reads as diligent and is the one inference no
    // repository can support: a container name is not a host. The manifest
    // parsed, `--dry-run` passed, and `fleet up` failed on a fleet with no
    // node called mongo.
    // And it must not have thrown the source away.
    //
    // A compose file saying `image: nginx:alpine` with `./frontend` mounted
    // into it is faithfully read as "this service is that image" — and it is,
    // on one machine. On a node there is no ./frontend to mount, so the
    // service came up serving nginx's welcome page while every status said
    // running. The manifest was valid, the deploy succeeded, and the site was
    // gone.
    const draftBuilds = new Set(
      draftParsed.services.filter((svc) => svc.build).map((svc) => svc.name)
    )
    const lostSource = suggested.services
      .filter((svc) => draftBuilds.has(svc.name) && !svc.build)
      .map((svc) => svc.name)
    if (lostSource.length) {
      await refund()
      return {
        status: 'kept_draft',
        reason:
          `The review replaced the build of ${lostSource.join(', ')} with a prebuilt image. ` +
          `Source in this repository has to be built — a public image on a node cannot contain it.`,
      }
    }

    const known = new Set(nodeNames)
    const invented = suggested.services.filter((svc) => svc.node && !known.has(svc.node))
    if (invented.length) {
      await refund()
      return {
        status: 'kept_draft',
        reason:
          `The review named ${invented.map((s) => `"${s.node}"`).join(', ')}, which ` +
          (nodeNames.length
            ? `is not a node in this fleet. This fleet has: ${nodeNames.join(', ')}.`
            : 'is not a node in this fleet.'),
      }
    }
  } catch (err) {
    await refund()
    return {
      status: 'kept_draft',
      reason:
        err instanceof ManifestError
          ? `The suggested manifest was rejected: ${err.issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`
          : 'The suggested manifest could not be parsed.',
    }
  }

  return {
    status: 'ok',
    manifest: reply.manifest,
    notes: reply.notes,
    questions: reply.questions,
    changed: !same(reply.manifest, opts.draft),
    model,
    usage: { used, limit },
  }
}
