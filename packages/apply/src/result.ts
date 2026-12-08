// result.json: what an agent run asks the apply job to write to GitHub. The agent writes it, so it is untrusted: every
// field is checked here, and nothing in it decides where the result goes (issue, branch, base): those come from the
// workflow. See docs/result.md.

export const RESULT_VERSION = 1

export const LIMITS = {
  /** result.json itself. */
  resultBytes: 1_000_000,
  /** The status comment and the pull request body (GitHub allows 65,536 characters). */
  text: 60_000,
  title: 256,
  labels: 10,
  /** Replies in review threads, and the characters of each. */
  replies: 50,
  reply: 10_000,
  /**
   * Apps in `e2e`, and the characters of an app's name and of its detail: the block the apply job puts before the
   * pull request body and the summary (e2e.ts) must fit into GitHub's 65,536 characters next to `text`.
   */
  e2e: 20,
  e2eApp: 50,
  e2eDetail: 150,
}

/** Labels the agent may remove: the `agent:` namespace, at most 50 characters as on GitHub. */
export const LABEL = /^agent:[a-z0-9][a-z0-9-]{0,43}$/

/**
 * Labels the agent may add: the state labels. Not the playbook labels (`agent:<playbook>`): a label the App adds
 * starts workflows, so the agent could start another playbook, such as `setup`, or loop.
 */
export const STATE_LABELS = ['agent:working', 'agent:needs-info', 'agent:needs-approval', 'agent:done', 'agent:failed', 'agent:not-runtime-verified']

export type Outcome = 'pull-request' | 'comment' | 'failed'

/**
 * How an app's e2e tests ended on the agent's runner, at the result's head commit. `passed`: every test of the app's
 * specs passed. `failed`: a test failed, or passed in one run and failed in another. `not-run`: no run completed.
 */
export type E2eStatus = 'passed' | 'failed' | 'not-run'

export const E2E_STATUSES: E2eStatus[] = ['passed', 'failed', 'not-run']

/** An app's name as the profile gives it: a folder or an Angular project. It is shown as code, so no backticks. */
const E2E_APP = /^[\w@.-][\w@./-]*$/

export interface E2eRun {
  app: string
  status: E2eStatus
  /** One line: what ran, with its counts, or why nothing ran. A table cell, so without `|`. */
  detail: string
}

export interface AgentResult {
  version: typeof RESULT_VERSION
  /**
   * `pull-request`: the bundle holds commits for a pull request. `comment`: no commits, only the status comment.
   * `failed`: the playbook did not reach its result; the status comment says why.
   */
  outcome: Outcome
  /** The status comment, Markdown. */
  summary: string
  labels?: { add?: string[], remove?: string[] }
  /** Required with outcome `pull-request`, not allowed otherwise. */
  pullRequest?: { title: string, body: string, draft?: boolean }
  /**
   * Answers in review threads of the agent branch's open pull request: `comment` is a comment id of the thread, as
   * pull-request.md shows it. The apply job posts only those of that pull request's threads.
   */
  replies?: Array<{ comment: number, body: string }>
  /**
   * The e2e runs on the agent's runner, one entry per app the pull request changes; only with outcome `pull-request`.
   * The apply job shows them before the pull request body and the summary (e2e.ts). The agent's own statement, as the
   * rest of the file: it only makes a pull request a draft, never the reverse.
   */
  e2e?: E2eRun[]
}

export type Parsed = { ok: true, result: AgentResult } | { ok: false, errors: string[] }

const OUTCOMES: Outcome[] = ['pull-request', 'comment', 'failed']

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function unknownKeys(value: Record<string, unknown>, allowed: string[], at: string, errors: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      errors.push(`${at}${JSON.stringify(key)}: unknown field`)
  }
}

function text(value: unknown, at: string, max: number, errors: string[]): void {
  if (typeof value !== 'string' || value.trim() === '')
    errors.push(`${at}: must be a non-empty string`)
  else if (value.length > max)
    errors.push(`${at}: ${value.length} characters, at most ${max}`)
}

function labels(value: unknown, at: string, errors: string[], allowed?: string[]): number {
  if (value === undefined)
    return 0
  if (!Array.isArray(value)) {
    errors.push(`${at}: must be a list of labels`)
    return 0
  }
  for (const label of value) {
    if (typeof label !== 'string' || !LABEL.test(label))
      errors.push(`${at}: ${JSON.stringify(label)} is not an agent:<name> label (lowercase letters, digits, hyphens)`)
    else if (allowed && !allowed.includes(label))
      errors.push(`${at}: ${label} is not a state label (${allowed.join(', ')})`)
  }
  return value.length
}

/** Parses and checks result.json. All errors at once, so that one run can fix them all. */
export function parseResult(source: string): Parsed {
  if (Buffer.byteLength(source) > LIMITS.resultBytes)
    return { ok: false, errors: [`result.json: ${Buffer.byteLength(source)} bytes, at most ${LIMITS.resultBytes}`] }
  let value: unknown
  try {
    value = JSON.parse(source)
  }
  catch (error) {
    return { ok: false, errors: [`result.json is not valid JSON: ${(error as Error).message}`] }
  }
  if (!isObject(value))
    return { ok: false, errors: ['result.json must be a JSON object'] }

  const errors: string[] = []
  unknownKeys(value, ['version', 'outcome', 'summary', 'labels', 'pullRequest', 'replies', 'e2e'], '', errors)
  if (value.version !== RESULT_VERSION)
    errors.push(`version: must be ${RESULT_VERSION}`)
  if (!OUTCOMES.includes(value.outcome as Outcome))
    errors.push(`outcome: must be one of ${OUTCOMES.join(', ')}`)
  text(value.summary, 'summary', LIMITS.text, errors)

  if (value.labels !== undefined) {
    if (!isObject(value.labels)) {
      errors.push('labels: must be an object with add and remove')
    }
    else {
      unknownKeys(value.labels, ['add', 'remove'], 'labels.', errors)
      const count = labels(value.labels.add, 'labels.add', errors, STATE_LABELS) + labels(value.labels.remove, 'labels.remove', errors)
      if (count > LIMITS.labels)
        errors.push(`labels: ${count} labels, at most ${LIMITS.labels}`)
    }
  }

  if (value.pullRequest !== undefined) {
    if (!isObject(value.pullRequest)) {
      errors.push('pullRequest: must be an object with title and body')
    }
    else {
      unknownKeys(value.pullRequest, ['title', 'body', 'draft'], 'pullRequest.', errors)
      text(value.pullRequest.title, 'pullRequest.title', LIMITS.title, errors)
      if (typeof value.pullRequest.title === 'string' && /[\r\n]/.test(value.pullRequest.title))
        errors.push('pullRequest.title: must be one line')
      text(value.pullRequest.body, 'pullRequest.body', LIMITS.text, errors)
      if (value.pullRequest.draft !== undefined && typeof value.pullRequest.draft !== 'boolean')
        errors.push('pullRequest.draft: must be true or false')
    }
  }
  if (value.replies !== undefined) {
    if (!Array.isArray(value.replies)) {
      errors.push('replies: must be a list of { comment, body }')
    }
    else {
      if (value.replies.length > LIMITS.replies)
        errors.push(`replies: ${value.replies.length} replies, at most ${LIMITS.replies}`)
      const seen = new Set<number>()
      value.replies.forEach((reply: unknown, index) => {
        const at = `replies[${index}]`
        if (!isObject(reply)) {
          errors.push(`${at}: must be an object with comment and body`)
          return
        }
        unknownKeys(reply, ['comment', 'body'], `${at}.`, errors)
        if (typeof reply.comment !== 'number' || !Number.isSafeInteger(reply.comment) || reply.comment < 1)
          errors.push(`${at}.comment: must be the id of a review comment, a positive integer`)
        else if (seen.has(reply.comment))
          errors.push(`${at}.comment: ${reply.comment} has a reply already; one reply per comment`)
        else
          seen.add(reply.comment)
        text(reply.body, `${at}.body`, LIMITS.reply, errors)
      })
    }
  }
  if (value.outcome === 'failed' && value.replies !== undefined)
    errors.push('replies: not allowed with outcome failed')

  if (value.e2e !== undefined) {
    if (!Array.isArray(value.e2e) || value.e2e.length === 0) {
      errors.push('e2e: must be a list of { app, status, detail }, one per app the pull request changes; leave it out when it changes none')
    }
    else {
      if (value.e2e.length > LIMITS.e2e)
        errors.push(`e2e: ${value.e2e.length} apps, at most ${LIMITS.e2e}`)
      const seen = new Set<string>()
      value.e2e.forEach((run: unknown, index) => {
        const at = `e2e[${index}]`
        if (!isObject(run)) {
          errors.push(`${at}: must be an object with app, status, and detail`)
          return
        }
        unknownKeys(run, ['app', 'status', 'detail'], `${at}.`, errors)
        if (typeof run.app !== 'string' || !E2E_APP.test(run.app) || run.app.length > LIMITS.e2eApp)
          errors.push(`${at}.app: must be the app's name from the profile (letters, digits, and @ . / _ -; at most ${LIMITS.e2eApp} characters)`)
        else if (seen.has(run.app))
          errors.push(`${at}.app: ${run.app} has an entry already; one per app`)
        else
          seen.add(run.app)
        if (!E2E_STATUSES.includes(run.status as E2eStatus))
          errors.push(`${at}.status: must be one of ${E2E_STATUSES.join(', ')}`)
        text(run.detail, `${at}.detail`, LIMITS.e2eDetail, errors)
        if (typeof run.detail === 'string' && /[\r\n|]/.test(run.detail))
          errors.push(`${at}.detail: must be one line without "|": it is a table cell`)
      })
    }
  }
  if (value.outcome !== 'pull-request' && value.e2e !== undefined)
    errors.push(`e2e: only allowed with outcome pull-request, not ${String(value.outcome)}`)

  if (value.outcome === 'pull-request' && value.pullRequest === undefined)
    errors.push('pullRequest: required with outcome pull-request')
  if (value.outcome !== 'pull-request' && value.pullRequest !== undefined)
    errors.push(`pullRequest: only allowed with outcome pull-request, not ${String(value.outcome)}`)

  return errors.length > 0 ? { ok: false, errors } : { ok: true, result: value as unknown as AgentResult }
}
