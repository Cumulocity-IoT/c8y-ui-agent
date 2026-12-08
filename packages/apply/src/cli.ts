#!/usr/bin/env node
// c8y-ui-apply: the agent job's bundle and result check, and the apply job's check and writes. See docs/result.md.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { acknowledgment } from './acknowledge'
import { apply } from './apply'
import { bundle } from './bundle'
import { check, PLAYBOOK, UsageError } from './check'
import type { AgentStop, CheckOptions } from './check'
import { deadline } from './deadline'
import { resolvePullRequest, startsReview, writeContext } from './context'
import { GitHub } from './github'
import { EVIDENCE, listPlaybooks, PlaybookError, resolvePlaybook, runPrompt } from './playbook'
import type { Evidence } from './playbook'
import { parseResult } from './result'
import { route, RouteError } from './route'
import type { Trigger } from './route'
import { openWorld, pullWorld, readWorld, sealWorld, worldBlob, WorldError, worldPath, worldPlan } from './world'
import type { SealContext } from './world'

const USAGE = `Usage:
  c8y-ui-apply route [--event <file>] [--event-name <name>]
                                             whether the event starts a run (filter job; default: GITHUB_EVENT_PATH,
                                             GITHUB_EVENT_NAME); step outputs run, number, playbook, trigger, comment,
                                             pull-request (a command on a pull request), subject (its node id)
  c8y-ui-apply target --pull-request <n> [--trigger <trigger> --comment <id>]
                                             the issue and playbook of the agent's pull request (context job): step
                                             outputs number and playbook; exit 3 and step output error for another one;
                                             step output duplicate for a line comment whose review starts the run with
                                             another command; read token in GH_TOKEN, repository in GITHUB_REPOSITORY
  c8y-ui-apply context --number <n> --playbook <name> --default-sha <sha> --out <dir>
                       [--comment <id> --trigger <trigger>] [--pull-request <n>]
                                             the issue thread, the open pull request, and the request as files, and the
                                             run's base (context job); step outputs base, rework, stale, pull-request;
                                             read token in GH_TOKEN, repository in GITHUB_REPOSITORY
  c8y-ui-apply acknowledge --context <result> --number <n> [--subject <node id>] [--error <text>] [--run-url <url>]
                                             react with eyes to the command that started the run, or comment on <n> why
                                             it cannot run: the context job's result, the target error (acknowledge
                                             job); App token in GH_TOKEN, repository in GITHUB_REPOSITORY
  c8y-ui-apply validate <result.json>        check result.json (for the agent; exit 1 with the errors)
  c8y-ui-apply deadline --timeout-minutes <n>  the agent step's limit: seconds for timeout and the deadline (UTC), on one line
  c8y-ui-apply bundle --base <sha> --out <file> [--dir <checkout>] [--wip]
                                             the agent's commits since the base as a git bundle
  c8y-ui-apply playbooks --pack <dir> [--dir <checkout>]
                                             the playbooks the repository can run (docs/pack.md)
  c8y-ui-apply playbook <name> --pack <dir> [--dir <checkout>] [--prompt <file>]
                                             one playbook; --prompt writes the run's system prompt; exit 3 and step
                                             output error when the repository cannot run it
  c8y-ui-apply world plan [--dir <checkout>] whether world.pull of .c8y-agent/config.yml asks for a prepare job (D8):
                                             step outputs pull and environment; exit 3 and step output error when invalid
  c8y-ui-apply world pull --profile <file> [--dir <checkout>]
                                             run world.pull.command with this environment (the tenant's credentials),
                                             then check the world file the profile names
  c8y-ui-apply world seal --profile <file> --out <file> [--dir <checkout>]
                                             step outputs file and blob: the world's path and git blob id
  c8y-ui-apply world open <sealed> --out <file>
                                             the world, encrypted for this run (secret in C8Y_UI_AGENT_SEAL_SECRET,
                                             GITHUB_REPOSITORY, GITHUB_RUN_ID), and back
  c8y-ui-apply check <options>               check result and bundle in a fresh checkout; no token
  c8y-ui-apply apply <options> --bot-login <login> [--run-url <url>] [--remove-label <label>]… [--report <n>] [--not-started]
                     [--playbook-evidence <level>]
                                             check again, then push, open the pull request, reply, label and comment;
                                             --report: the pull request for the status comment (default: the issue);
                                             --playbook-evidence: the playbook's evidence from c8y-ui-apply playbook
                                             (static, observed, regression): above static, a pull request shows the
                                             e2e block also when the result names no e2e run;
                                             --not-started: the agent never ran (playbook error, world pull): the
                                             not-started comment, and no state labels;
                                             token in GH_TOKEN, repository in GITHUB_REPOSITORY

Options of check and apply:
  --result <file>          result.json of the agent job
  --bundle <file>          its git bundle, if it made commits
  --base <sha>             the commit the run started from (from the workflow, not the agent job)
  --stale <sha>            the stale agent branch's head the run replaces (c8y-ui-apply context's output stale)
  --world-file <path>      the pulled world's path, which no commit may add (c8y-ui-apply world seal's output file)
  --world-blob <id>        its git blob id, which no commit may add at any path (output blob)
  --default-branch <name>  the repository's default branch
  --number <n>             the issue or pull request of the run
  --playbook <name>        the run's playbook
  --playbook-result <r>    its result from c8y-ui-apply playbook: pull-request or comment (comment allows no pull request)
  --dir <checkout>         the fresh checkout, with fetch-depth 0 (default: the working directory)
  --default-ref <ref>      the default branch in the checkout (default: origin/<default-branch>)
  --agent-exit <code>      exit code of the agent's command, for the message when result.json is missing;
                           --agent-seconds <n> how long it ran
  --agent-result <type>    subtype of Claude Code's result event (error_max_budget_usd, …), for the same message
  --timeout-minutes <n>    the workflow's timeout-minutes, and --max-budget-usd <n> its budget, for the same message
`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'result': { type: 'string' },
    'bundle': { type: 'string' },
    'base': { type: 'string' },
    'stale': { type: 'string' },
    'world-file': { type: 'string' },
    'world-blob': { type: 'string' },
    'default-branch': { type: 'string' },
    'default-ref': { type: 'string' },
    'number': { type: 'string' },
    'playbook': { type: 'string' },
    'playbook-result': { type: 'string' },
    'playbook-evidence': { type: 'string' },
    'agent-exit': { type: 'string' },
    'agent-result': { type: 'string' },
    'timeout-minutes': { type: 'string' },
    'max-budget-usd': { type: 'string' },
    'agent-seconds': { type: 'string' },
    'wip': { type: 'boolean' },
    'not-started': { type: 'boolean' },
    'dir': { type: 'string' },
    'out': { type: 'string' },
    'pack': { type: 'string' },
    'profile': { type: 'string' },
    'prompt': { type: 'string' },
    'bot-login': { type: 'string' },
    'run-url': { type: 'string' },
    'remove-label': { type: 'string', multiple: true },
    'event': { type: 'string' },
    'event-name': { type: 'string' },
    'default-sha': { type: 'string' },
    'comment': { type: 'string' },
    'trigger': { type: 'string' },
    'pull-request': { type: 'string' },
    'report': { type: 'string' },
    'subject': { type: 'string' },
    'error': { type: 'string' },
    'context': { type: 'string' },
    'help': { type: 'boolean', short: 'h' },
  },
})

const out = (value: unknown): void => void process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
// One line per message: a newline in the agent's text must not start a line the runner reads as a workflow command.
const log = (line: string): void => void process.stderr.write(`${line.replace(/[\r\n]+/g, ' ')}\n`)

function github(): { github: GitHub, repository: string, token: string } {
  const token = process.env.GH_TOKEN
  const repository = process.env.GITHUB_REPOSITORY
  if (!token || !repository)
    throw new UsageError('GH_TOKEN and GITHUB_REPOSITORY must be set in the environment')
  return { github: new GitHub({ token, repository }), repository, token }
}

function positive(name: 'number' | 'comment' | 'pull-request' | 'report'): number {
  const value = required(name)
  if (!/^[1-9]\d{0,15}$/.test(value))
    throw new UsageError(`--${name} must be a positive integer, not ${value}`)
  return Number(value)
}

function required(name: keyof typeof values): string {
  const value = values[name]
  if (typeof value !== 'string' || value === '')
    throw new UsageError(`--${name} is required\n\n${USAGE}`)
  return value
}

/**
 * How the agent's step ended. The exit code and the result subtype come from the agent job, which the agent controls:
 * they only choose a message, and anything unexpected is dropped instead of failing the apply job.
 */
function agentStop(): AgentStop {
  const exit = values['agent-exit'] ?? ''
  const result = values['agent-result'] ?? ''
  const number = (value = ''): number | undefined => /^\d{1,6}(?:\.\d{1,2})?$/.test(value) ? Number(value) : undefined
  return {
    ...(/^\d{1,3}$/.test(exit) ? { exit: Number(exit) } : {}),
    ...(/^\d{1,6}$/.test(values['agent-seconds'] ?? '') ? { seconds: Number(values['agent-seconds']) } : {}),
    ...(/^[a-z_]{1,40}$/.test(result) ? { result } : {}),
    ...(number(values['timeout-minutes']) === undefined ? {} : { timeoutMinutes: number(values['timeout-minutes']) }),
    ...(number(values['max-budget-usd']) === undefined ? {} : { budgetUsd: number(values['max-budget-usd']) }),
  }
}

function checkOptions(): CheckOptions {
  return {
    dir: resolve(values.dir ?? '.'),
    resultFile: resolve(required('result')),
    bundleFile: values.bundle ? resolve(values.bundle) : undefined,
    base: required('base'),
    ...(values.stale ? { stale: values.stale } : {}),
    ...(values['world-file'] || values['world-blob'] ? { world: { file: values['world-file'] || undefined, blob: values['world-blob'] || undefined } } : {}),
    defaultBranch: required('default-branch'),
    defaultRef: values['default-ref'],
    number: Number(required('number')),
    playbook: required('playbook'),
    playbookResult: values['playbook-result'] as CheckOptions['playbookResult'],
    agent: agentStop(),
  }
}

/** A step output for the workflow, when run in GitHub Actions. */
function output(name: string, value: string): void {
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
}

async function main(): Promise<number> {
  const [command, file] = positionals
  if (values.help || !command) {
    process.stdout.write(USAGE)
    return values.help ? 0 : 2
  }
  switch (command) {
    case 'route': {
      const eventFile = values.event ?? process.env.GITHUB_EVENT_PATH
      const eventName = values['event-name'] ?? process.env.GITHUB_EVENT_NAME
      if (!eventFile || !eventName)
        throw new UsageError('route needs --event and --event-name, or GITHUB_EVENT_PATH and GITHUB_EVENT_NAME')
      let routed
      try {
        routed = route(eventName, JSON.parse(readFileSync(eventFile, 'utf8')))
      }
      catch (error) {
        if (error instanceof RouteError)
          throw new UsageError(error.message)
        throw error
      }
      output('run', String(routed.run))
      if (routed.run) {
        const pull = 'pullRequest' in routed ? routed.pullRequest : undefined
        const issue = 'number' in routed ? routed : undefined
        output('number', issue ? String(issue.number) : '')
        output('playbook', issue?.playbook ?? '')
        output('pull-request', pull === undefined ? '' : String(pull))
        output('trigger', routed.trigger)
        output('comment', routed.comment === undefined ? '' : String(routed.comment))
        output('subject', routed.subject ?? '')
        log(issue ? `run: ${issue.playbook} on #${issue.number} (${routed.trigger})` : `run: the agent's pull request #${pull} (${routed.trigger})`)
      }
      else {
        log(`no run: ${routed.reason}`)
      }
      out(routed)
      return 0
    }
    case 'target': {
      const { github: client, repository } = github()
      const pull = positive('pull-request')
      const target = await resolvePullRequest(client, pull, repository)
      if (!target.ok) {
        output('error', target.error)
        log(target.error)
        return 3
      }
      if (values.trigger === 'review-comment' && !(await startsReview(client, pull, positive('comment')))) {
        const reason = 'another command of the same review starts the run'
        output('duplicate', reason)
        log(`no run: ${reason}`)
        return 0
      }
      output('number', String(target.number))
      output('playbook', target.playbook)
      out(target)
      return 0
    }
    case 'acknowledge': {
      const { github: client } = github()
      if (values.subject && !/^[\w=-]{1,100}$/.test(values.subject))
        throw new UsageError(`--subject must be a node id, not ${values.subject}`)
      const answer = acknowledgment({
        context: required('context'),
        ...(values.subject ? { subject: values.subject } : {}),
        ...(values.error ? { refused: values.error } : {}),
        ...(values['run-url'] ? { runUrl: values['run-url'] } : {}),
      })
      if (answer && 'react' in answer) {
        await client.react(answer.react, 'EYES')
        log('reacted with eyes')
      }
      else if (answer) {
        await client.createComment(positive('number'), answer.comment)
        log('answered: the run did not start')
      }
      return 0
    }
    case 'context': {
      const playbook = required('playbook')
      if (!PLAYBOOK.test(playbook))
        throw new UsageError(`--playbook must be a playbook name, not ${playbook}`)
      const defaultSha = required('default-sha')
      if (!/^[0-9a-f]{40}$/.test(defaultSha))
        throw new UsageError('--default-sha must be a full commit SHA')
      const trigger = values.trigger as Trigger | undefined
      if (trigger !== undefined && !['label', 'comment', 'dispatch', 'review', 'review-comment'].includes(trigger))
        throw new UsageError(`--trigger must be label, comment, dispatch, review, or review-comment, not ${trigger}`)
      if ((trigger === 'review' || trigger === 'review-comment') && !values['pull-request'])
        throw new UsageError(`--trigger ${trigger} needs --pull-request`)
      const context = await writeContext({
        github: github().github,
        number: positive('number'),
        playbook,
        defaultSha,
        out: resolve(required('out')),
        ...(values.comment ? { comment: positive('comment') } : {}),
        ...(trigger ? { trigger } : {}),
        ...(values['pull-request'] ? { pullRequest: positive('pull-request') } : {}),
      })
      output('base', context.base)
      output('rework', String(context.rework))
      output('stale', context.stale ?? '')
      output('pull-request', context.pullRequest === undefined ? '' : String(context.pullRequest))
      if (context.pullRequest !== undefined)
        log(`the run continues pull request #${context.pullRequest}${context.omittedReview ? `; pull-request.md leaves out ${context.omittedReview} item(s) for size` : ''}`)
      if (context.stale)
        log(`the agent branch's pull requests are closed: the run starts from the default branch and replaces ${context.stale.slice(0, 12)}`)
      if (context.omitted > 0)
        log(`issue.md leaves out the ${context.omitted} oldest comment(s) for size`)
      out(context)
      return 0
    }
    case 'validate': {
      if (!file)
        throw new UsageError('validate needs a result.json')
      const parsed = parseResult(readFileSync(file, 'utf8'))
      if (parsed.ok) {
        log('result.json is valid')
        // Valid, because a playbook without runtime evidence has no e2e run to name; the agent cannot miss the effect.
        if (parsed.result.outcome === 'pull-request' && parsed.result.e2e === undefined)
          log('note: no e2e entries. If the playbook\'s evidence is observed or regression, the pull request opens as a draft that starts with "E2E tests on the agent\'s runner: not reported".')
        return 0
      }
      for (const error of parsed.errors)
        log(error)
      return 1
    }
    case 'deadline': {
      const limits = deadline(required('timeout-minutes'))
      process.stdout.write(`${limits.seconds} ${limits.deadline}\n`)
      return 0
    }
    case 'bundle': {
      const result = bundle({ dir: resolve(values.dir ?? '.'), base: required('base'), file: resolve(required('out')), wip: values.wip === true })
      if (result.wip?.committed)
        log('the changes to tracked files are in the bundle as a wip commit')
      else if (result.wip)
        log(`no wip commit: ${result.wip.reason}`)
      if (result.uncommitted.length > 0)
        log(`not in the bundle, because not committed: ${result.uncommitted.join(', ')}`)
      out(result)
      return 0
    }
    case 'playbooks': {
      const list = listPlaybooks({ pack: resolve(required('pack')), dir: resolve(values.dir ?? '.') })
      for (const error of list.errors)
        log(error)
      out({ ...list, playbooks: list.playbooks.map(({ body: _body, ...playbook }) => playbook) })
      return 0
    }
    case 'playbook': {
      if (!file)
        throw new UsageError('playbook needs a name')
      const pack = resolve(required('pack'))
      let playbook
      try {
        playbook = resolvePlaybook(file, { pack, dir: resolve(values.dir ?? '.') })
      }
      catch (error) {
        // The repository cannot run it: the workflow reports this on the issue instead of starting the agent.
        if (!(error instanceof PlaybookError))
          throw error
        const message = error.message.replace(/[\r\n]+/g, ' ')
        output('error', message)
        log(message)
        return 3
      }
      if (values.prompt)
        writeFileSync(resolve(values.prompt), runPrompt(playbook, pack))
      output('evidence', playbook.evidence)
      output('result', playbook.result)
      out(playbook)
      return 0
    }
    case 'check': {
      const report = check(checkOptions())
      output('ok', String(report.ok))
      for (const violation of report.violations)
        log(`${violation.rule}: ${violation.message}`)
      out({ ...report, result: undefined })
      return 0
    }
    case 'apply': {
      const { github: client, repository, token } = github()
      const removeLabels = values['remove-label'] ?? []
      for (const label of removeLabels) {
        if (!/^agent:[a-z0-9][a-z0-9-]{0,43}$/.test(label))
          throw new UsageError(`--remove-label takes agent:<name> labels, not ${label}`)
      }
      const evidence = values['playbook-evidence'] as Evidence | undefined
      if (evidence !== undefined && !EVIDENCE.includes(evidence))
        throw new UsageError(`--playbook-evidence must be one of ${EVIDENCE.join(', ')}, not ${evidence}`)
      const applied = await apply({
        ...checkOptions(),
        github: client,
        repository,
        token,
        botLogin: required('bot-login'),
        runUrl: values['run-url'],
        removeLabels,
        ...(values.report ? { report: positive('report') } : {}),
        ...(values['not-started'] ? { notStarted: true } : {}),
        ...(evidence ? { playbookEvidence: evidence } : {}),
        log,
      })
      if (applied.pullRequest)
        output('pull-request', String(applied.pullRequest.number))
      out({ ok: applied.ok, error: applied.error, violations: applied.report.violations, pullRequest: applied.pullRequest, comment: applied.comment })
      return applied.ok ? 0 : 1
    }
    case 'world':
      return world(file)
    default:
      throw new UsageError(`unknown command ${command}\n\n${USAGE}`)
  }
}

function sealContext(): SealContext {
  return { secret: process.env.C8Y_UI_AGENT_SEAL_SECRET ?? '', repository: process.env.GITHUB_REPOSITORY ?? '', runId: process.env.GITHUB_RUN_ID ?? '' }
}

/** The prepare job's steps (D8). A WorldError is the repository's: a message and exit 1, or exit 3 for the plan. */
function world(action: string | undefined): number {
  const dir = resolve(values.dir ?? '.')
  const file = (): string => worldPath(dir, JSON.parse(readFileSync(resolve(required('profile')), 'utf8')))
  try {
    switch (action) {
      case 'plan': {
        const plan = worldPlan(dir)
        output('pull', String(plan !== undefined))
        output('environment', plan?.environment ?? '')
        out(plan ?? null)
        return 0
      }
      case 'pull': {
        const plan = worldPlan(dir)
        if (!plan)
          throw new WorldError('.c8y-agent/config.yml has no world.pull')
        const world = file()
        // The seal's secret never reaches the repository's command.
        const { C8Y_UI_AGENT_SEAL_SECRET: _secret, ...env } = process.env
        pullWorld({ dir, plan, world, env })
        log(`pulled ${world}`)
        return 0
      }
      case 'seal': {
        const world = file()
        writeFileSync(resolve(required('out')), sealWorld(readWorld(dir, world), sealContext()))
        output('file', world.split('\\').join('/'))
        output('blob', worldBlob(dir, world))
        return 0
      }
      case 'open': {
        const sealed = positionals[2]
        if (!sealed)
          throw new UsageError('world open needs the sealed file')
        writeFileSync(resolve(required('out')), openWorld(readFileSync(resolve(sealed)), sealContext()), { mode: 0o600 })
        return 0
      }
      default:
        throw new UsageError(`world takes plan, pull, seal, or open\n\n${USAGE}`)
    }
  }
  catch (error) {
    if (!(error instanceof WorldError))
      throw error
    const message = error.message.replace(/[\r\n]+/g, ' ')
    log(message)
    if (action === 'plan') {
      output('error', message)
      return 3
    }
    return 1
  }
}

main().then((code) => {
  process.exitCode = code
}, (error: unknown) => {
  log(error instanceof Error ? error.message : String(error))
  process.exitCode = 2
})
