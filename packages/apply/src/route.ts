// The filter job: decides from the event alone whether a run starts, for which issue and playbook; for a command on a
// pull request, the context job reads both from its branch. No token, no checkout. See docs/workflow.md.
import { PLAYBOOK } from './check'
import { E2E_LABELS } from './e2e'
import { STATE_LABELS } from './result'

export const HANDLE = '@c8y-ui-agent'

/** Who may start a run with a comment. Labels need triage access anyway; a dispatch needs write access. */
export const ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR']

/**
 * What started the run: `comment` is a comment on an issue or in a pull request's conversation, `review` a pull request
 * review's body, `review-comment` a comment on a line of a pull request.
 */
export type Trigger = 'label' | 'comment' | 'dispatch' | 'review' | 'review-comment'

/** A command on a pull request names no playbook and no issue: the context job reads both from the pull request's branch. */
export type Route =
  | { run: false, reason: string }
  | { run: true, number: number, playbook: string, trigger: Trigger, comment?: number, subject?: string }
  | { run: true, pullRequest: number, trigger: Trigger, comment: number, subject?: string }

/** The fields of the event payloads that routing reads. */
export interface RouteEvent {
  action?: string
  sender?: { login?: string, type?: string }
  label?: { name?: string }
  issue?: { number?: number, pull_request?: unknown, user?: { login?: string }, author_association?: string }
  comment?: { id?: number, node_id?: string, body?: string | null, author_association?: string }
  review?: { id?: number, node_id?: string, body?: string | null, author_association?: string }
  pull_request?: { number?: number, head?: { repo?: { full_name?: string } | null } }
  repository?: { full_name?: string }
  inputs?: Record<string, unknown>
}

export class RouteError extends Error {}

const skip = (reason: string): Route => ({ run: false, reason })

/**
 * The command in a comment: the first line that starts with the handle, outside fenced code and block quotes, so a
 * quoted earlier command does not start a run again. On an issue, the word after the handle is the playbook (default
 * `triage`) and the rest of the line is the request; `text` is everything after the handle, for a command on a pull
 * request (requestOnPullRequest). Returns undefined without a command, and a name that is no valid playbook name as
 * is, for the caller to reject.
 */
export function parseCommand(body: string): { name: string, request: string, text: string } | undefined {
  // An open fence: its character and length. CommonMark closes it with the same character, at least as long, and no
  // info string. Lines indented by four spaces or more are code too.
  let fence: { char: string, length: number } | undefined
  for (const raw of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw)
    if (marker) {
      const char = marker[1]![0]!
      const length = marker[1]!.length
      if (fence === undefined)
        fence = { char, length }
      else if (char === fence.char && length >= fence.length && marker[2]!.trim() === '')
        fence = undefined
      continue
    }
    if (fence !== undefined || /^( {4}|\t)/.test(raw))
      continue
    const line = raw.trim()
    if (line.startsWith('>'))
      continue
    const match = new RegExp(`^${HANDLE}(?![\\w-])(.*)$`, 'i').exec(line)
    if (!match)
      continue
    const text = match[1]!.trim()
    const [word = '', ...rest] = text.split(/\s+/)
    return { name: word.replace(/[,.:;!?]+$/, '').toLowerCase() || 'triage', request: rest.join(' '), text }
  }
  return undefined
}

/**
 * The request of a command on a pull request: the pull request's branch names the playbook, so the words after the
 * handle are the request, without a first word that repeats the branch's playbook (`@c8y-ui-agent fix keep the API`).
 */
export function requestOnPullRequest(text: string, playbook: string): string {
  const [word = '', ...rest] = text.trim().split(/\s+/)
  return word.replace(/[,.:;!?]+$/, '').toLowerCase() === playbook ? rest.join(' ') : text.trim()
}

/** A GraphQL node id from the event, for the acknowledge job's reaction; anything else is dropped. */
const subject = (id: unknown): { subject?: string } =>
  typeof id === 'string' && /^[\w=-]{1,100}$/.test(id) ? { subject: id } : {}

/** A command on a pull request, from its conversation, a review, or a review comment. */
function onPullRequest(number: number, trigger: Trigger, item: { id?: number, node_id?: string, body?: string | null, author_association?: string } | undefined): Route {
  if (!parseCommand(item?.body ?? ''))
    return skip(`no ${HANDLE} command`)
  const association = item?.author_association ?? 'NONE'
  if (!ASSOCIATIONS.includes(association))
    return skip(`the author's association ${association} cannot start a run`)
  if (typeof item?.id !== 'number')
    return skip(`no ${trigger} id in the event`)
  return { run: true, pullRequest: number, trigger, comment: item.id, ...subject(item.node_id) }
}

function dispatch(event: RouteEvent): Route {
  const issue = String(event.inputs?.issue ?? '').trim()
  const playbook = String(event.inputs?.playbook ?? '').trim()
  if (!/^[1-9]\d{0,9}$/.test(issue))
    throw new RouteError(`workflow_dispatch needs the input issue, an issue number, not "${issue.slice(0, 20)}"`)
  if (!PLAYBOOK.test(playbook))
    throw new RouteError('workflow_dispatch needs the input playbook, a playbook name')
  return { run: true, number: Number(issue), playbook, trigger: 'dispatch' }
}

/** Decides whether the event starts a run. Throws RouteError for a dispatch with invalid inputs. */
export function route(eventName: string, event: RouteEvent): Route {
  if (eventName === 'workflow_dispatch')
    return dispatch(event)
  if (event.sender?.type === 'Bot')
    return skip(`sent by the bot ${event.sender.login ?? ''}`.trim())
  if (eventName === 'pull_request_review' || eventName === 'pull_request_review_comment') {
    const review = eventName === 'pull_request_review'
    if (event.action !== (review ? 'submitted' : 'created'))
      return skip(`${eventName} ${event.action ?? ''}: only ${review ? 'submitted' : 'created'} starts a run`)
    const pull = event.pull_request?.number
    if (typeof pull !== 'number')
      return skip(`no pull request in the ${eventName} event`)
    // The agent's branches are in the repository itself; a fork's pull request is never one of them.
    const head = event.pull_request?.head?.repo?.full_name
    if (!head || head !== event.repository?.full_name)
      return skip('a pull request from another repository')
    return onPullRequest(pull, review ? 'review' : 'review-comment', review ? event.review : event.comment)
  }

  const number = event.issue?.number
  if (typeof number !== 'number')
    return skip(`no issue in the ${eventName} event`)

  if (eventName === 'issues') {
    if (event.action !== 'labeled')
      return skip(`issues ${event.action ?? ''}: only labeled starts a run`)
    // A label from an issue template arrives with the issue: its author is the sender. Only those who may start
    // runs start one that way.
    const opener = event.issue?.user?.login
    if (opener !== undefined && opener === event.sender?.login && !ASSOCIATIONS.includes(event.issue?.author_association ?? 'NONE'))
      return skip(`the label was added by the issue's author, whose association ${event.issue?.author_association ?? 'NONE'} cannot start a run`)
    const label = event.label?.name ?? ''
    if (!label.startsWith('agent:') || STATE_LABELS.includes(label) || E2E_LABELS.includes(label))
      return skip(`the label ${label} is no playbook label`)
    const playbook = label.slice('agent:'.length)
    if (!PLAYBOOK.test(playbook))
      return skip(`the label ${label} is no playbook label`)
    return { run: true, number, playbook, trigger: 'label' }
  }

  if (eventName === 'issue_comment') {
    if (event.action !== 'created')
      return skip(`issue_comment ${event.action ?? ''}: only created starts a run`)
    if (event.issue?.pull_request)
      return onPullRequest(number, 'comment', event.comment)
    const command = parseCommand(event.comment?.body ?? '')
    if (!command)
      return skip(`no ${HANDLE} command`)
    const association = event.comment?.author_association ?? 'NONE'
    if (!ASSOCIATIONS.includes(association))
      return skip(`the author's association ${association} cannot start a run`)
    if (!PLAYBOOK.test(command.name))
      return skip('the command names no valid playbook')
    return { run: true, number, playbook: command.name, trigger: 'comment', ...(event.comment?.id ? { comment: event.comment.id } : {}), ...subject(event.comment?.node_id) }
  }

  return skip(`the event ${eventName} starts no run`)
}
