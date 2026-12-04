// The context job: the issue thread, the agent's open pull request with its reviews, and the request as files for the
// agent, and the run's base commit. A read token; the agent job gets the files, never the token. See docs/workflow.md.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { branchName, PLAYBOOK } from './check'
import type { Comment, GitHub, Issue, PullRequest, Review, ReviewThread } from './github'
import { parseCommand, requestOnPullRequest } from './route'
import type { Trigger } from './route'

/** Characters of issue.md: the issue and as many of the newest comments as fit. */
export const CONTEXT_LIMIT = 400_000

export interface ContextOptions {
  github: GitHub
  number: number
  playbook: string
  /** The head of the default branch, from the context job's checkout. */
  defaultSha: string
  /** The comment, review, or review comment that started the run. */
  comment?: number
  /** What `comment` is: an issue or pull request conversation comment (default), a review, or a review comment. */
  trigger?: Trigger
  /** The pull request the command was written on, if any: its request names no playbook. */
  pullRequest?: number
  /** The directory for issue.md, pull-request.md, and request.md. */
  out: string
}

export interface Context {
  /**
   * The agent branch's head if a rework round continues it, otherwise the default branch's head. A rework round
   * continues any agent branch that is not stale.
   */
  base: string
  /** Whether the run continues the agent branch. */
  rework: boolean
  /**
   * The head of a stale agent branch: every pull request from it is closed or merged, and the branch is still at the head
   * of one of them. The run starts from the default branch, and the apply job replaces the branch only while it is
   * still at this commit.
   */
  stale?: string
  files: string[]
  /** Comments left out of issue.md for its size. */
  omitted: number
  /** The agent branch's open pull request, which the run continues: pull-request.md describes it. */
  pullRequest?: number
  /** Reviews, threads, and comments left out of pull-request.md for its size or the thread limit. */
  omittedReview?: number
}

/** The agent's branch: `agent/<issue>-<playbook>`. */
const AGENT_BRANCH = /^agent\/([1-9]\d{0,9})-(.+)$/

export type Target = { ok: true, number: number, playbook: string } | { ok: false, error: string }

/**
 * The issue and playbook of a command on a pull request, from the pull request's branch. Only the agent's own open pull
 * requests, from a branch of this repository, are worked on; the error says why another one is not.
 */
export async function resolvePullRequest(github: GitHub, number: number, repository: string): Promise<Target> {
  const pull = await github.pullRequest(number)
  const branch = pull.head?.ref ?? ''
  const match = AGENT_BRANCH.exec(branch)
  // Branch names are anyone's text: no backticks, one line, short.
  const shown = `\`${branch.replace(/[`\r\n]/g, '').slice(0, 100)}\``
  if (pull.head?.repo?.full_name !== repository)
    return { ok: false, error: `#${number} comes from another repository; the agent works only on its own pull requests, from agent/<issue>-<playbook> branches of this repository.` }
  if (!match || !PLAYBOOK.test(match[2]!))
    return { ok: false, error: `#${number} is not the agent's: its branch ${shown} is not agent/<issue>-<playbook>. The agent works only on its own pull requests; start a run on an issue instead.` }
  if (pull.state !== 'open')
    return { ok: false, error: `#${number} is closed. Start a run on issue #${match[1]} instead: it starts again from the default branch.` }
  return { ok: true, number: Number(match[1]), playbook: match[2]! }
}

const by = (user: { login: string } | null | undefined, association?: string): string =>
  `@${user?.login ?? 'ghost'}${association ? ` (${association})` : ''}`

const labelName = (label: { name?: string } | string): string => typeof label === 'string' ? label : label.name ?? ''

/** Every line of a body as a block quote, so text in it cannot pass for a heading of this file, such as another comment's. */
export const quote = (text: string | null | undefined): string =>
  (text?.trim() || '(empty)').split(/\r?\n/).map(line => line ? `> ${line}` : '>').join('\n')

function header(issue: Issue): string {
  const labels = (issue.labels ?? []).map(labelName).filter(Boolean)
  return [
    `# #${issue.number}: ${issue.title}`,
    '',
    `${issue.pull_request ? 'Pull request' : 'Issue'}, ${issue.state ?? 'open'}, opened by ${by(issue.user, issue.author_association)}${labels.length > 0 ? `. Labels: ${labels.join(', ')}` : ''}`,
    '',
    quote(issue.body),
  ].join('\n')
}

const section = (comment: Comment, level = '##'): string =>
  [`${level} Comment ${comment.id} by ${by(comment.user, comment.author_association)}${comment.created_at ? `, ${comment.created_at}` : ''}`, '', quote(comment.body)].join('\n')

/** The thread as Markdown: the issue, then its comments, oldest first; the oldest comments go first when it is too long. */
export function threadMarkdown(issue: Issue, comments: Comment[], limit = CONTEXT_LIMIT): { text: string, omitted: number } {
  const head = header(issue)
  const kept: string[] = []
  let size = head.length
  for (const comment of [...comments].reverse()) {
    const text = section(comment)
    if (size + text.length + 2 > limit)
      break
    kept.unshift(text)
    size += text.length + 2
  }
  const omitted = comments.length - kept.length
  const note = omitted > 0 ? [`(${omitted} older comment(s) left out for size.)`] : []
  return { text: `${[head, ...note, ...kept].join('\n\n')}\n`, omitted }
}

/**
 * Whether a line comment's command starts the run of its review. Submitting a review fires one event for its body and
 * one per line comment, so one submission could start several runs on the same base, and all but the first would be
 * rejected after an hour. The review's body's command starts it; without one, the review's first line comment with a
 * command does.
 */
export async function startsReview(github: GitHub, pullRequest: number, comment: number): Promise<boolean> {
  const review = (await github.reviewComment(comment)).pull_request_review_id
  if (!review)
    return true
  if (parseCommand((await github.review(pullRequest, review)).body ?? ''))
    return false
  const commands = (await github.reviewCommentsOf(pullRequest, review)).filter(c => parseCommand(c.body ?? '')).map(c => c.id)
  return commands.length === 0 || Math.min(...commands) === comment
}

/** A section of pull-request.md; when the file is too long, the lowest `keep` goes first. Headings are always kept. */
interface Part { text: string, keep: number }

function reviewSection(review: Review): string {
  const at = [review.state?.toLowerCase().replace(/_/g, ' '), review.submitted_at, review.commit_id ? `on ${review.commit_id.slice(0, 12)}` : undefined].filter(Boolean).join(', ')
  return [`### Review ${review.id} by ${by(review.user, review.author_association)}${at ? `, ${at}` : ''}`, '', quote(review.body)].join('\n')
}

function threadSection(thread: ReviewThread): string {
  const first = thread.comments.nodes[0]
  const id = (value: string | number | undefined): number | string => value === undefined ? '?' : Number(value)
  const line = thread.line ?? thread.originalLine
  const state = [thread.isResolved ? 'resolved' : 'unresolved', thread.isOutdated ? 'outdated: the line changed since' : undefined].filter(Boolean).join(', ')
  // The path is text from the pull request: one line, no backticks.
  const path = thread.path.replace(/[`\r\n]/g, '')
  const lines = [`### Thread ${id(first?.fullDatabaseId)} on \`${path}\`${line ? ` line ${line}` : ''} (${state})`]
  if (first?.diffHunk)
    lines.push('', 'The diff it comments on:', '', quote(first.diffHunk.split('\n').slice(-12).join('\n')))
  for (const comment of thread.comments.nodes)
    lines.push('', section({ id: Number(comment.fullDatabaseId), body: comment.body, user: comment.author, author_association: comment.authorAssociation, created_at: comment.createdAt }, '####'))
  if (thread.comments.totalCount > thread.comments.nodes.length)
    lines.push('', `(${thread.comments.totalCount - thread.comments.nodes.length} later comment(s) of this thread left out.)`)
  return lines.join('\n')
}

/**
 * The agent branch's open pull request as Markdown: its body, the reviews, the review threads (unresolved first), and
 * the conversation. Every body is quoted, as in issue.md. When it is too long, resolved threads, then the oldest
 * conversation comments, go first.
 */
export function pullRequestMarkdown(pull: PullRequest, reviews: Review[], threads: ReviewThread[], comments: Comment[], limit = CONTEXT_LIMIT, more = false): { text: string, omitted: number } {
  const head = [
    `# Pull request #${pull.number}: ${pull.title ?? ''}`,
    '',
    `${pull.draft ? 'Draft pull request' : 'Pull request'}, ${pull.state ?? 'open'}, opened by ${by(pull.user, pull.author_association)}, head ${pull.head?.sha?.slice(0, 12) ?? '?'}. The run continues its branch.`,
    '',
    quote(pull.body),
  ].join('\n')
  const open = threads.filter(t => !t.isResolved)
  const resolved = threads.filter(t => t.isResolved)
  // A review without a body and with the state "commented" only holds line comments: the threads show them.
  const said = reviews.filter(r => (r.body ?? '').trim() !== '' || (r.state !== 'COMMENTED' && r.state !== 'PENDING'))
  const heading = (title: string, empty: boolean): Part => ({ text: empty ? `## ${title}\n\nNone.` : `## ${title}`, keep: Infinity })
  // Unresolved threads and reviews first, then the conversation, newest first; resolved threads last.
  const parts: Part[] = [
    heading('Unresolved review threads', open.length === 0),
    ...open.map(t => ({ text: threadSection(t), keep: 4 })),
    heading('Reviews', said.length === 0),
    ...said.map(r => ({ text: reviewSection(r), keep: 3 })),
    heading('Conversation', comments.length === 0),
    ...comments.map((c, index) => ({ text: section(c, '###'), keep: 2 + index / comments.length })),
    heading('Resolved review threads', resolved.length === 0),
    ...resolved.map(t => ({ text: threadSection(t), keep: 1 })),
  ]
  const kept = new Set<Part>()
  let size = head.length
  // Stops at the first part that does not fit: a smaller part of lower rank must not take the place of a larger one.
  for (const part of [...parts].sort((a, b) => b.keep - a.keep)) {
    if (size + part.text.length + 2 > limit)
      break
    kept.add(part)
    size += part.text.length + 2
  }
  const omitted = parts.filter(part => part.keep !== Infinity && !kept.has(part)).length
  const notes = [
    ...omitted > 0 ? [`(${omitted} review(s), thread(s), or comment(s) left out for size.)`] : [],
    ...more ? ['(More review threads than were read; the rest are left out.)'] : [],
  ]
  return { text: `${[head, ...notes, ...parts.filter(part => kept.has(part)).map(part => part.text)].join('\n\n')}\n`, omitted }
}

/** The command's text: the review, review comment, or comment that started the run. */
async function commandBody(github: GitHub, options: ContextOptions, comments: Comment[]): Promise<Comment> {
  const id = options.comment!
  if (options.trigger === 'review') {
    const review = await github.review(options.pullRequest!, id)
    return { id: review.id, body: review.body, user: review.user, author_association: review.author_association }
  }
  if (options.trigger === 'review-comment')
    return github.reviewComment(id)
  return comments.find(c => c.id === id) ?? github.comment(id)
}

export async function writeContext(options: ContextOptions): Promise<Context> {
  const { github, number } = options
  const [issue, comments, branchHead] = await Promise.all([
    github.issue(number),
    github.comments(number),
    github.branchHead(branchName(number, options.playbook)),
  ])
  mkdirSync(options.out, { recursive: true })
  const thread = threadMarkdown(issue, comments)
  writeFileSync(join(options.out, 'issue.md'), thread.text)
  const files = ['issue.md']
  if (options.comment !== undefined) {
    const request = await commandBody(github, options, comments)
    // Only the command line: the rest of the comment can quote anyone, and stays in issue.md or pull-request.md.
    const command = parseCommand(request.body ?? '')
    const words = options.pullRequest === undefined ? command?.request : requestOnPullRequest(command?.text ?? '', options.playbook)
    const where = options.pullRequest === undefined
      ? `comment ${request.id} (in issue.md)`
      : `${options.trigger === 'review' ? 'review' : 'comment'} ${request.id} on pull request #${options.pullRequest} (in pull-request.md)`
    writeFileSync(join(options.out, 'request.md'), [
      `# The request`,
      '',
      `${by(request.user, request.author_association)} started this run with ${where}. The words after the command:`,
      '',
      quote(words || '(none)'),
      '',
    ].join('\n'))
    files.push('request.md')
  }
  // A closed pull request was rejected, a merged one is done: neither's commits belong in the next run. Stale only while
  // the branch is still at such a pull request's head: commits pushed after it closed (an apply job that pushed and
  // failed to open the next pull request, or a person) are continued.
  const pulls = branchHead === undefined ? [] : await github.pullRequests(branchName(number, options.playbook), 'all')
  const stale = branchHead !== undefined && pulls.every(pull => pull.state !== 'open') && pulls.some(pull => pull.head?.sha === branchHead)
  if (stale)
    return { base: options.defaultSha, rework: false, stale: branchHead, files, omitted: thread.omitted }
  const context: Context = { base: branchHead ?? options.defaultSha, rework: branchHead !== undefined, files, omitted: thread.omitted }
  // A rework round, from the issue or the pull request: the agent reads the reviews it answers.
  const open = pulls.find(pull => pull.state === 'open')
  if (open) {
    const [reviews, threads, conversation] = await Promise.all([github.reviews(open.number), github.reviewThreads(open.number), github.comments(open.number)])
    const review = pullRequestMarkdown(open, reviews, threads.threads, conversation, CONTEXT_LIMIT, threads.more)
    writeFileSync(join(options.out, 'pull-request.md'), review.text)
    files.splice(1, 0, 'pull-request.md')
    context.pullRequest = open.number
    context.omittedReview = review.omitted
  }
  return context
}
