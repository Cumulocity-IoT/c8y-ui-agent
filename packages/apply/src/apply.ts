// The apply job's writes, after check(): push the agent branch, open or update the pull request, reply in its review
// threads, set labels, and edit the status comment. A rejected result pushes nothing and only reports why. See
// docs/result.md.
import { branchName, check, UsageError } from './check'
import type { CheckOptions, CheckReport } from './check'
import { E2E_LABELS, e2eReport, needsE2e, withoutE2e } from './e2e'
import type { E2eReport } from './e2e'
import { git } from './git'
import type { GitHub, PullRequest } from './github'
import type { Evidence } from './playbook'
import type { AgentResult } from './result'
import type { Violation } from './paths'

/**
 * Marks the status comment of one playbook, together with the App's login as its author: each playbook keeps its own
 * comment, so a failed fix run does not replace the triage. Comments with the marker of v0.11.0 and before
 * (`<!-- c8y-ui-agent:status -->`, one for all playbooks) are left as they are.
 */
export function statusMarker(playbook: string): string {
  return `<!-- c8y-ui-agent:status:${playbook} -->`
}

/**
 * Marks the one status comment for commands whose agent never started: an unknown or switched-off playbook, an
 * invalid world.pull, a failed world pull. Its own prefix, so no playbook name can match it.
 */
export const NOT_STARTED_MARKER = '<!-- c8y-ui-agent:not-started -->'

export const FAILED_LABEL = 'agent:failed'
/** The label of a run that reached its result; it and agent:failed exclude each other, and the last run's stays. */
export const DONE_LABEL = 'agent:done'

export interface ApplyOptions extends CheckOptions {
  github: GitHub
  /** `owner/name`. */
  repository: string
  /** The App's bot login (`<app-slug>[bot]`): only its comments are status comments. */
  botLogin: string
  /** Token for `git push`; the GitHub client has its own. */
  token: string
  /** Default: `<GITHUB_SERVER_URL>/<repository>.git`. */
  remote?: string
  /** Link to the workflow run, for the status comment. */
  runUrl?: string
  /** Labels the run removes whatever its result, such as the playbook label that started it, so it can start again. */
  removeLabels?: string[]
  /**
   * Where the status comment goes: the pull request a command on it started the run from. Default: the issue
   * (`number`), which also gets the labels.
   */
  report?: number
  /**
   * The agent never started (the workflow's playbook error or failed world pull): the status comment goes to the
   * not-started comment, and the state labels stay as the last agent run left them.
   */
  notStarted?: boolean
  /**
   * The playbook's minimum evidence, from its resolution in the workflow (`c8y-ui-apply playbook`): above `static`, a
   * pull request shows the e2e block also when the result names no e2e run. Without it, only when it names some.
   */
  playbookEvidence?: Evidence
  log?: (line: string) => void
}

export interface Applied {
  ok: boolean
  report: CheckReport
  /** Set when the push or a GitHub call failed after the check passed. */
  error?: string
  pullRequest?: { number: number, url: string }
  comment?: number
}

const oneLine = (text: string): string => text.replace(/\r?\n/g, ' ')

const footer = (runUrl?: string): string => runUrl ? `\n\n<sub>[Run](${runUrl})</sub>` : ''

/** The status comment of a rejected result, without its marker. */
export function rejection(violations: Violation[], options: { commits?: number, runUrl?: string } = {}): string {
  const commits = options.commits ?? 0
  return [
    '**The run\'s result was rejected. Nothing was pushed.**',
    '',
    ...violations.map(v => `- \`${v.rule}\`: ${oneLine(v.message)}`),
    ...commits > 0 ? ['', `The run's ${commits === 1 ? 'commit is' : `${commits} commits are`} kept in its artifact \`c8y-ui-agent-result\` for 30 days.`] : [],
  ].join('\n') + footer(options.runUrl)
}

/** Creates or edits the playbook's status comment; `body` comes without the marker. */
async function upsertStatus(options: ApplyOptions, body: string): Promise<number> {
  const target = options.report ?? options.number
  const marker = options.notStarted ? NOT_STARTED_MARKER : statusMarker(options.playbook)
  const existing = (await options.github.comments(target))
    .find(c => c.user?.login === options.botLogin && c.body?.includes(marker))
  const text = `${marker}\n${body}`
  return existing
    ? (await options.github.updateComment(existing.id, text)).id
    : (await options.github.createComment(target, text)).id
}

/**
 * Marks the issue failed: agent:failed in, agent:done out, and the labels the run always removes. A run whose agent
 * never started only removes those.
 */
async function markFailed(options: ApplyOptions): Promise<void> {
  for (const label of new Set([...options.removeLabels ?? [], ...options.notStarted ? [] : [DONE_LABEL]]))
    await options.github.removeLabel(options.number, label)
  if (!options.notStarted)
    await options.github.addLabels(options.number, [FAILED_LABEL])
}

/**
 * The agent's replies, each in the thread of a review comment of the branch's open pull request: comments of other
 * pull requests or issues are never answered. Returns what was not posted, for the status comment; a failed reply
 * does not fail the run.
 */
async function postReplies(options: ApplyOptions, branch: string, replies: NonNullable<AgentResult['replies']>, pull?: PullRequest): Promise<string[]> {
  const all = `${replies.length} repl${replies.length === 1 ? 'y' : 'ies'}`
  let open: PullRequest | undefined
  let first: Map<number, number>
  try {
    open = pull ?? await options.github.openPullRequest(branch)
    if (!open)
      return [`${all}: no open pull request from ${branch}`]
    // A reply goes to the thread's first comment: GitHub does not take replies to replies.
    first = new Map((await options.github.reviewComments(open.number)).map(c => [c.id, c.in_reply_to_id ?? c.id]))
  }
  catch (error) {
    return [`${all}: ${oneLine((error as Error).message)}`]
  }
  const missed: string[] = []
  const answered = new Set<number>()
  for (const reply of replies) {
    const thread = first.get(reply.comment)
    if (thread === undefined) {
      missed.push(`comment ${reply.comment}: not a review comment of #${open.number}`)
      continue
    }
    if (answered.has(thread)) {
      missed.push(`comment ${reply.comment}: its thread has a reply already`)
      continue
    }
    answered.add(thread)
    try {
      await options.github.replyToReviewComment(open.number, thread, reply.body)
    }
    catch (error) {
      missed.push(`comment ${reply.comment}: ${oneLine((error as Error).message)}`)
    }
  }
  options.log?.(`replied in ${replies.length - missed.length} review thread(s)`)
  return missed
}

/**
 * The pull request's e2e label: the one of the block's state, and neither when every app passed. On the pull request,
 * not the issue: that is where its state is read.
 */
async function labelE2e(options: ApplyOptions, pullRequest: number, e2e: E2eReport): Promise<void> {
  for (const label of E2E_LABELS.filter(label => label !== e2e.label))
    await options.github.removeLabel(pullRequest, label)
  if (e2e.label)
    await options.github.addLabels(pullRequest, [e2e.label])
}

/** git configuration for the push, through the environment: the token is not on the command line or in the checkout's config. */
export function pushEnv(remote: string, token: string): Record<string, string> {
  if (!/^https?:\/\//.test(remote))
    return {}
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${new URL(remote).origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  }
}

function push(options: ApplyOptions, report: CheckReport, head: string): void {
  const remote = options.remote ?? `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${options.repository}.git`
  const ref = `refs/heads/${report.branch}`
  // No plain --force: a branch that moved since the run started rejects the push. A branch already at head is a no-op.
  // A stale branch is replaced only while it is at the head the check saw.
  const env = pushEnv(remote, options.token)
  const run = git(options.dir)
  if (!report.replaces) {
    run(['push', '--quiet', '--no-verify', remote, `${head}:${ref}`], { env })
    return
  }
  try {
    run(['push', '--quiet', '--no-verify', `--force-with-lease=${ref}:${report.replaces}`, remote, `${head}:${ref}`], { env })
  }
  catch (error) {
    // Someone deleted the stale branch after the check's checkout: create it, again without force.
    if (run(['ls-remote', '--heads', remote, ref], { env }).trim() !== '')
      throw error
    run(['push', '--quiet', '--no-verify', remote, `${head}:${ref}`], { env })
  }
}

/** Pushes nothing: the status comment names the rules, agent:failed is added, and agent:done removed. */
async function reject(options: ApplyOptions, report: CheckReport, violations: Violation[]): Promise<Applied> {
  options.log?.(`rejected: ${violations.length} violation(s)`)
  try {
    const comment = await upsertStatus(options, rejection(violations, { commits: report.commits, runUrl: options.runUrl }))
    await markFailed(options)
    return { ok: false, report: { ...report, ok: false, violations }, comment }
  }
  catch (error) {
    return { ok: false, report: { ...report, ok: false, violations }, error: `reporting the rejection failed: ${(error as Error).message}` }
  }
}

export async function apply(options: ApplyOptions): Promise<Applied> {
  const log = options.log ?? (() => {})
  let report: CheckReport
  try {
    report = check(options)
  }
  catch (error) {
    // Invalid workflow inputs are the workflow's bug; anything else the agent's output caused gets a status comment.
    if (error instanceof UsageError)
      throw error
    const violation = { rule: 'check', message: `the check failed: ${(error as Error).message}` }
    return reject(options, { ok: false, violations: [violation], branch: branchName(options.number, options.playbook), base: options.base, commits: 0, files: [] }, [violation])
  }
  if (!report.ok || !report.result)
    return reject(options, report, report.violations)

  const result = report.result
  // The agent's e2e runs, in the same form before the pull request body and the summary (D24).
  const e2e = result.outcome === 'pull-request' && report.head
    ? e2eReport(result.e2e, { required: needsE2e(options.playbookEvidence), head: report.head })
    : undefined
  // Before the agent's text, without a block the agent copied from the last round's body.
  const withE2e = (text: string): string => e2e ? `${e2e.text}\n\n${withoutE2e(text)}` : text
  let pullRequest: PullRequest | undefined
  try {
    if (result.outcome === 'pull-request' && report.head && result.pullRequest) {
      const { title } = result.pullRequest
      const body = withE2e(result.pullRequest.body)
      // E2e tests that failed or did not run on the agent's runner: a draft, whatever the result asks for.
      const draft = result.pullRequest.draft === true || (e2e !== undefined && e2e.state !== 'passed')
      const open = await options.github.openPullRequest(report.branch)
      // The setup playbook changes .c8y-agent/ only in a draft; a pull request someone marked ready is not one.
      const config = report.files.filter(file => file.startsWith('.c8y-agent/'))
      if (open && !open.draft && config.length > 0) {
        return reject(options, report, config.map(file =>
          ({ rule: 'agent-config', file, message: `${file} is protected: pull request #${open.number} is not a draft` })))
      }
      // Someone reopened the stale branch's pull request after the run started: its commits are wanted again.
      if (open && report.replaces) {
        return reject(options, report, [{ rule: 'base', message: `pull request #${open.number} from ${report.branch} was reopened after the run started; run again to continue it` }])
      }
      push(options, report, report.head)
      log(`pushed ${report.commits} commit(s) to ${report.branch}`)
      pullRequest = open
        ? await options.github.updatePullRequest(open.number, { title, body })
        : await options.github.createPullRequest({ title, body, head: report.branch, base: options.defaultBranch, draft })
      log(`pull request #${pullRequest.number}`)
      if (e2e) {
        await labelE2e(options, pullRequest.number, e2e)
        log(`e2e on the agent's runner: ${e2e.state}`)
      }
    }
    const missed = result.replies?.length ? await postReplies(options, report.branch, result.replies, pullRequest) : []
    if (options.notStarted) {
      for (const label of options.removeLabels ?? [])
        await options.github.removeLabel(options.number, label)
    }
    else {
      const add = [...new Set([...result.labels?.add ?? [], ...result.outcome === 'failed' ? [FAILED_LABEL] : []])]
      // agent:failed and agent:done exclude each other: a result that did not fail clears agent:failed from an earlier
      // run, and one that failed clears agent:done, unless it adds both itself.
      const remove = [...new Set([...result.labels?.remove ?? [], ...options.removeLabels ?? [], add.includes(FAILED_LABEL) ? DONE_LABEL : FAILED_LABEL])]
      for (const label of remove.filter(label => !add.includes(label)))
        await options.github.removeLabel(options.number, label)
      await options.github.addLabels(options.number, add)
    }
    // No link to the pull request in its own status comment.
    const link = pullRequest && pullRequest.number !== options.report ? `\n\nPull request: #${pullRequest.number}` : ''
    const notPosted = missed.length > 0 ? `\n\nReplies not posted: ${missed.join('; ')}.` : ''
    const comment = await upsertStatus(options, `${withE2e(result.summary)}${link}${notPosted}${footer(options.runUrl)}`)
    return {
      ok: true,
      report,
      comment,
      ...(pullRequest ? { pullRequest: { number: pullRequest.number, url: pullRequest.html_url } } : {}),
    }
  }
  catch (error) {
    const message = (error as Error).message
    log(`failed: ${message}`)
    let comment: number | undefined
    try {
      comment = await upsertStatus(options, [
        `**The result passed its checks, but writing it failed:** ${oneLine(message)}`,
        '',
        withE2e(result.summary),
      ].join('\n') + footer(options.runUrl))
      await markFailed(options)
    }
    catch (reportError) {
      log(`reporting the failure failed: ${(reportError as Error).message}`)
    }
    return { ok: false, report, error: message, ...(comment === undefined ? {} : { comment }) }
  }
}
