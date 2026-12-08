import { describe, expect, it } from 'vitest'
import { parseCommand, requestOnPullRequest, route, RouteError } from '../src/route'

const comment = (body: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  action: 'created',
  sender: { login: 'alice', type: 'User' },
  issue: { number: 61 },
  comment: { id: 900, node_id: 'IC_kw900', body, author_association: 'MEMBER' },
  ...extra,
})

describe('parseCommand', () => {
  it('reads the playbook and the request from the first command line', () => {
    expect(parseCommand('@c8y-ui-agent fix, but do not change packages/shared')).toEqual({ name: 'fix', request: 'but do not change packages/shared', text: 'fix, but do not change packages/shared' })
    expect(parseCommand('Thanks!\n\n  @C8Y-UI-Agent Triage')).toEqual({ name: 'triage', request: '', text: 'Triage' })
  })

  it('defaults to triage', () => {
    expect(parseCommand('@c8y-ui-agent')).toEqual({ name: 'triage', request: '', text: '' })
  })

  it('ignores mentions inside a line, quotes, and fenced code', () => {
    expect(parseCommand('ask @c8y-ui-agent fix')).toBeUndefined()
    expect(parseCommand('> @c8y-ui-agent fix')).toBeUndefined()
    expect(parseCommand('```\n@c8y-ui-agent fix\n```')).toBeUndefined()
    expect(parseCommand('~~~md\n```\n@c8y-ui-agent fix\n~~~\n@c8y-ui-agent triage')).toMatchObject({ name: 'triage', request: '' })
    expect(parseCommand('@c8y-ui-agent-bot fix')).toBeUndefined()
  })

  it('closes a fence only with a fence of the same character, as long, without info string', () => {
    expect(parseCommand('````\n```\n@c8y-ui-agent fix\n````')).toBeUndefined()
    expect(parseCommand('```\n```js\n@c8y-ui-agent fix\n```')).toBeUndefined()
    expect(parseCommand('    @c8y-ui-agent fix')).toBeUndefined()
    expect(parseCommand('```\ncode\n```\n@c8y-ui-agent fix')).toMatchObject({ name: 'fix', request: '' })
  })
})

describe('requestOnPullRequest', () => {
  it('drops a first word that repeats the branch\'s playbook, and keeps any other', () => {
    expect(requestOnPullRequest('fix check the comment from @reviewer', 'fix')).toBe('check the comment from @reviewer')
    expect(requestOnPullRequest('Fix: keep the API', 'fix')).toBe('keep the API')
    expect(requestOnPullRequest('please address the review', 'fix')).toBe('please address the review')
    expect(requestOnPullRequest('', 'fix')).toBe('')
  })
})

describe('route', () => {
  it('starts a run for a member\'s command on an issue', () => {
    expect(route('issue_comment', comment('@c8y-ui-agent fix'))).toEqual({ run: true, number: 61, playbook: 'fix', trigger: 'comment', comment: 900, subject: 'IC_kw900' })
  })

  it('starts a run for a member\'s command in a pull request\'s conversation, whatever the words after the handle', () => {
    const onPull = { issue: { number: 150, pull_request: { url: 'x' } } }
    expect(route('issue_comment', comment('> Date param is missing\n\n@c8y-ui-agent fix check the comment', onPull)))
      .toEqual({ run: true, pullRequest: 150, trigger: 'comment', comment: 900, subject: 'IC_kw900' })
    expect(route('issue_comment', comment('@c8y-ui-agent über alles', onPull))).toMatchObject({ run: true, pullRequest: 150 })
    expect(route('issue_comment', comment('@c8y-ui-agent fix', { ...onPull, comment: { id: 1, body: '@c8y-ui-agent fix', author_association: 'NONE' } })))
      .toMatchObject({ run: false, reason: expect.stringContaining('NONE') })
    expect(route('issue_comment', comment('Looks good', onPull))).toMatchObject({ run: false })
  })

  it('starts a run for a command in a review or a review comment of a pull request from the repository itself', () => {
    const pull = { number: 150, head: { repo: { full_name: 'o/r' } } }
    const review = (body: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      action: 'submitted',
      sender: { login: 'reviewer', type: 'User' },
      repository: { full_name: 'o/r' },
      pull_request: pull,
      review: { id: 77, node_id: 'PRR_kw77', body, author_association: 'MEMBER' },
      ...extra,
    })
    expect(route('pull_request_review', review('Date param is missing.\n@c8y-ui-agent fix')))
      .toEqual({ run: true, pullRequest: 150, trigger: 'review', comment: 77, subject: 'PRR_kw77' })
    expect(route('pull_request_review', review(null))).toMatchObject({ run: false })
    expect(route('pull_request_review', review('@c8y-ui-agent fix', { action: 'edited' }))).toMatchObject({ run: false })
    expect(route('pull_request_review', review('@c8y-ui-agent fix', { pull_request: { number: 150, head: { repo: { full_name: 'fork/r' } } } })))
      .toMatchObject({ run: false, reason: expect.stringContaining('another repository') })
    expect(route('pull_request_review', review('@c8y-ui-agent fix', { pull_request: { number: 150, head: { repo: null } } })))
      .toMatchObject({ run: false })
    expect(route('pull_request_review', review('@c8y-ui-agent fix', { review: { id: 77, body: '@c8y-ui-agent fix', author_association: 'CONTRIBUTOR' } })))
      .toMatchObject({ run: false, reason: expect.stringContaining('CONTRIBUTOR') })

    const line = { action: 'created', sender: { login: 'reviewer', type: 'User' }, repository: { full_name: 'o/r' }, pull_request: pull, comment: { id: 88, node_id: 'PRRC_kw88', body: '@c8y-ui-agent use the date pipe here', author_association: 'OWNER' } }
    expect(route('pull_request_review_comment', line)).toEqual({ run: true, pullRequest: 150, trigger: 'review-comment', comment: 88, subject: 'PRRC_kw88' })
    expect(route('pull_request_review_comment', { ...line, action: 'edited' })).toMatchObject({ run: false })
    expect(route('pull_request_review_comment', { ...line, sender: { login: 'c8y-ui-agent[bot]', type: 'Bot' } })).toMatchObject({ run: false })
  })

  it('drops a subject that is no node id', () => {
    expect(route('issue_comment', comment('@c8y-ui-agent fix', { comment: { id: 900, node_id: 'x y', body: '@c8y-ui-agent fix', author_association: 'MEMBER' } })))
      .not.toHaveProperty('subject')
  })

  it('leaves the playbook name to the context job, as long as it is a name', () => {
    expect(route('issue_comment', comment('@c8y-ui-agent the widget is broken'))).toMatchObject({ run: true, playbook: 'the' })
    expect(route('issue_comment', comment('@c8y-ui-agent über'))).toMatchObject({ run: false, reason: 'the command names no valid playbook' })
  })

  it('does not run for others, bots, or edits', () => {
    expect(route('issue_comment', comment('@c8y-ui-agent fix', { comment: { id: 1, body: '@c8y-ui-agent fix', author_association: 'CONTRIBUTOR' } })))
      .toMatchObject({ run: false, reason: expect.stringContaining('CONTRIBUTOR') })
    expect(route('issue_comment', comment('@c8y-ui-agent fix', { comment: { id: 1, body: '@c8y-ui-agent fix' } })))
      .toMatchObject({ run: false, reason: expect.stringContaining('NONE') })
    expect(route('issue_comment', comment('@c8y-ui-agent fix', { sender: { login: 'c8y-ui-agent[bot]', type: 'Bot' } })))
      .toMatchObject({ run: false })
    expect(route('issue_comment', comment('@c8y-ui-agent fix', { action: 'edited' }))).toMatchObject({ run: false })
    expect(route('issue_comment', comment('Looks good'))).toMatchObject({ run: false })
  })

  it('starts a run for a playbook label, not for a state label', () => {
    const labeled = (name: string): Record<string, unknown> => ({ action: 'labeled', sender: { login: 'alice', type: 'User' }, issue: { number: 7 }, label: { name } })
    expect(route('issues', labeled('agent:fix'))).toEqual({ run: true, number: 7, playbook: 'fix', trigger: 'label' })
    expect(route('issues', labeled('agent:done'))).toMatchObject({ run: false })
    // The apply job's labels for a pull request's e2e state.
    expect(route('issues', labeled('agent:e2e-failed'))).toMatchObject({ run: false, reason: 'the label agent:e2e-failed is no playbook label' })
    expect(route('issues', labeled('agent:e2e-not-run'))).toMatchObject({ run: false })
    expect(route('issues', labeled('bug'))).toMatchObject({ run: false })
    expect(route('issues', labeled('agent:Fix'))).toMatchObject({ run: false })
    expect(route('issues', { ...labeled('agent:fix'), sender: { login: 'c8y-ui-agent[bot]', type: 'Bot' } })).toMatchObject({ run: false })
    expect(route('issues', { ...labeled('agent:fix'), action: 'opened' })).toMatchObject({ run: false })
  })

  it('does not run for a label an issue template adds for an author who cannot start runs', () => {
    const fromTemplate = (association: string): Record<string, unknown> => ({
      action: 'labeled',
      sender: { login: 'stranger', type: 'User' },
      issue: { number: 7, user: { login: 'stranger' }, author_association: association },
      label: { name: 'agent:triage' },
    })
    expect(route('issues', fromTemplate('NONE'))).toMatchObject({ run: false, reason: expect.stringContaining('issue\'s author') })
    expect(route('issues', fromTemplate('MEMBER'))).toMatchObject({ run: true, playbook: 'triage' })
    expect(route('issues', { ...fromTemplate('NONE'), sender: { login: 'maintainer', type: 'User' } })).toMatchObject({ run: true })
  })

  it('takes a dispatch\'s inputs, and rejects invalid ones', () => {
    expect(route('workflow_dispatch', { inputs: { issue: '61', playbook: 'triage' } })).toEqual({ run: true, number: 61, playbook: 'triage', trigger: 'dispatch' })
    expect(() => route('workflow_dispatch', { inputs: { issue: '0', playbook: 'triage' } })).toThrow(RouteError)
    expect(() => route('workflow_dispatch', { inputs: { issue: '61', playbook: '../x' } })).toThrow(RouteError)
    expect(() => route('workflow_dispatch', { inputs: {} })).toThrow(RouteError)
  })

  it('does not run for other events', () => {
    expect(route('pull_request', { action: 'opened', issue: { number: 1 } })).toMatchObject({ run: false })
    expect(route('push', {})).toMatchObject({ run: false })
  })
})
