import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apply, FAILED_LABEL, NOT_STARTED_MARKER, pushEnv, rejection, statusMarker } from '../src/apply'
import type { ApplyOptions } from '../src/apply'
import { bundle } from '../src/bundle'
import { GitHub } from '../src/github'
import { commit, repos, run } from './repo'
import type { Repos } from './repo'

const BOT = 'c8y-ui-agent[bot]'
const PR = { version: 1, outcome: 'pull-request', summary: 'Fixed the empty state.', labels: { add: ['agent:done'], remove: ['agent:fix'] }, pullRequest: { title: 'fix: x', body: 'Body' } }

interface Call { method: string, path: string, body?: unknown }

/** A GitHub API double: records calls, answers from `comments` and `pulls`. */
function fakeGitHub(state: { comments?: Array<{ id: number, body: string, user: { login: string } }>, pulls?: Array<{ number: number, html_url: string, draft?: boolean }>, reviewComments?: Array<{ id: number, in_reply_to_id?: number }> } = {}): { github: GitHub, calls: Call[] } {
  const calls: Call[] = []
  const fake = async (url: string, init: RequestInit): Promise<Response> => {
    const path = url.replace('https://api.test/repos/o/r', '')
    const body = init.body ? JSON.parse(String(init.body)) as unknown : undefined
    calls.push({ method: init.method!, path, ...(body === undefined ? {} : { body }) })
    const reply = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status })
    if (init.method === 'GET' && /^\/issues\/\d+\/comments/.test(path)) {
      const page = Number(new URL(path, 'https://x').searchParams.get('page'))
      return reply((state.comments ?? []).slice((page - 1) * 100, page * 100))
    }
    if (init.method === 'GET' && /^\/pulls\/\d+\/comments/.test(path))
      return reply(path.includes('page=1') ? state.reviewComments ?? [] : [])
    if (init.method === 'POST' && /^\/pulls\/\d+\/comments\/\d+\/replies$/.test(path))
      return path.includes('/comments/666/') ? reply({ message: 'Not Found' }, 404) : reply({ id: 1000 }, 201)
    if (init.method === 'GET' && path.startsWith('/pulls'))
      return reply(state.pulls ?? [])
    if (path === '/pulls')
      return reply({ number: 40, html_url: 'https://github.test/o/r/pull/40' }, 201)
    if (path.startsWith('/pulls/'))
      return reply({ number: 31, html_url: 'https://github.test/o/r/pull/31' })
    if (path.includes('/comments'))
      return reply({ id: 7 }, init.method === 'POST' ? 201 : 200)
    if (init.method === 'DELETE')
      return reply({ message: 'Label does not exist' }, 404)
    return reply([])
  }
  return { github: new GitHub({ token: 't', repository: 'o/r', apiUrl: 'https://api.test', fetch: fake as unknown as typeof fetch }), calls }
}

let r: Repos
beforeEach(() => {
  r = repos()
})
afterEach(() => r.cleanup())

function options(result: unknown, github: GitHub): ApplyOptions {
  const resultFile = join(r.root, 'result.json')
  writeFileSync(resultFile, JSON.stringify(result))
  const bundled = bundle({ dir: r.agent, base: r.base, file: join(r.root, 'agent.bundle') })
  return { dir: r.fresh, resultFile, bundleFile: bundled.file, base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix', github, repository: 'o/r', botLogin: BOT, token: 't', remote: r.origin, runUrl: 'https://github.test/run/1' }
}

const MARKER = statusMarker('fix')

describe('apply', () => {
  it('pushes the branch, opens the pull request, labels and comments', async () => {
    const head = commit(r.agent, { 'src/app.ts': 'fixed\n' })
    const { github, calls } = fakeGitHub()
    const applied = await apply(options(PR, github))
    expect(applied).toMatchObject({ ok: true, pullRequest: { number: 40 }, comment: 7 })
    expect(run(r.origin, 'rev-parse', 'refs/heads/agent/12-fix')).toBe(head)
    expect(calls.map(c => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'GET /pulls',
      'POST /pulls',
      'DELETE /issues/12/labels/agent%3Afix',
      'DELETE /issues/12/labels/agent%3Afailed',
      'POST /issues/12/labels',
      'GET /issues/12/comments',
      'POST /issues/12/comments',
    ])
    expect(calls[1]?.body).toEqual({ title: 'fix: x', body: 'Body', head: 'agent/12-fix', base: 'main', draft: false })
    expect(calls[4]?.body).toEqual({ labels: ['agent:done'] })
    expect(calls[6]?.body).toEqual({ body: `${MARKER}\nFixed the empty state.\n\nPull request: #40\n\n<sub>[Run](https://github.test/run/1)</sub>` })
  })

  it('puts the e2e block first in the pull request body and the status comment, and makes a failed run a labeled draft', async () => {
    const head = commit(r.agent, { 'src/app.ts': 'fixed\n' })
    const { github, calls } = fakeGitHub()
    const e2e = [
      { app: 'kpi-widget', status: 'passed', detail: '12 of 12 tests in 2 runs' },
      { app: 'layered-map-widget', status: 'failed', detail: '3 of 24 tests failed in 1 of 2 runs' },
    ]
    await apply({ ...options({ ...PR, e2e }, github), playbookEvidence: 'regression' })
    const block = [
      '> [!CAUTION]',
      `> ❌ **E2E tests on the agent's runner: failed** (1 failed, 1 passed) · commit \`${head.slice(0, 7)}\``,
      '>',
      '> | App | E2E tests | Detail |',
      '> |---|---|---|',
      '> | `layered-map-widget` | ❌ Failed | 3 of 24 tests failed in 1 of 2 runs |',
      '> | `kpi-widget` | ✅ Passed | 12 of 12 tests in 2 runs |',
      '>',
      '> Runs on the agent\'s own runner, as the agent reports them. Not CI: see the pull request\'s checks.',
    ].join('\n')
    expect(calls.map(c => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'GET /pulls',
      'POST /pulls',
      'DELETE /issues/40/labels/agent%3Ae2e-not-run',
      'POST /issues/40/labels',
      'DELETE /issues/12/labels/agent%3Afix',
      'DELETE /issues/12/labels/agent%3Afailed',
      'POST /issues/12/labels',
      'GET /issues/12/comments',
      'POST /issues/12/comments',
    ])
    // The result asks for no draft: the failed run decides.
    expect(calls[1]?.body).toEqual({ title: 'fix: x', body: `${block}\n\nBody`, head: 'agent/12-fix', base: 'main', draft: true })
    expect(calls[3]?.body).toEqual({ labels: ['agent:e2e-failed'] })
    expect(calls[8]?.body).toEqual({ body: `${MARKER}\n${block}\n\nFixed the empty state.\n\nPull request: #40\n\n<sub>[Run](https://github.test/run/1)</sub>` })
  })

  it('shows e2e runs that passed without forcing a draft, and clears the pull request\'s e2e labels', async () => {
    commit(r.agent, { 'src/app.ts': 'fixed\n' })
    const created = fakeGitHub()
    const e2e = [{ app: 'kpi-widget', status: 'passed', detail: '12 of 12 tests in 2 runs' }]
    await apply({ ...options({ ...PR, e2e }, created.github), playbookEvidence: 'regression' })
    expect(created.calls[1]?.body).toMatchObject({ draft: false, body: expect.stringMatching(/^> \[!NOTE\]\n> ✅ \*\*E2E tests on the agent's runner: passed\*\* · commit `[0-9a-f]{7}`\n[^]*\n\nBody$/) })
    expect(created.calls.filter(c => c.path.startsWith('/issues/40/labels')).map(c => `${c.method} ${c.path}`)).toEqual([
      'DELETE /issues/40/labels/agent%3Ae2e-failed',
      'DELETE /issues/40/labels/agent%3Ae2e-not-run',
    ])
  })

  it('says that no e2e run was reported where the playbook needs runtime evidence, and only there', async () => {
    commit(r.agent, { 'src/app.ts': 'fixed\n' })
    // An open pull request keeps its state: the block and the label say it.
    const open = fakeGitHub({ pulls: [{ number: 31, html_url: 'u', draft: false }] })
    // The agent copied the last round's block from the body it read: only this run's is shown.
    const copied = '> [!NOTE]\n> ✅ **E2E tests on the agent\'s runner: passed** · commit `1a2b3c4`\n>\n> | App | E2E tests | Detail |\n\nBody'
    await apply({ ...options({ ...PR, pullRequest: { title: 'fix: x', body: copied } }, open.github), playbookEvidence: 'observed' })
    const patch = open.calls.find(c => c.method === 'PATCH' && c.path === '/pulls/31')
    expect(patch?.body).toEqual({ title: 'fix: x', body: expect.stringMatching(/^> \[!WARNING\]\n> ⚠️ \*\*E2E tests on the agent's runner: not reported\*\*[^]*\n\nBody$/) })
    expect((patch?.body as { body: string }).body).not.toContain('1a2b3c4')
    expect(open.calls.find(c => c.path === '/issues/31/labels')?.body).toEqual({ labels: ['agent:e2e-not-run'] })

    const created = fakeGitHub()
    await apply({ ...options(PR, created.github), playbookEvidence: 'observed' })
    expect(created.calls[1]?.body).toMatchObject({ draft: true })

    const docs = fakeGitHub()
    await apply({ ...options(PR, docs.github), playbookEvidence: 'static' })
    expect(docs.calls[1]?.body).toEqual({ title: 'fix: x', body: 'Body', head: 'agent/12-fix', base: 'main', draft: false })
    expect(docs.calls.some(c => c.path.startsWith('/issues/40/labels'))).toBe(false)
  })

  it('updates the open pull request and only the App\'s status comment', async () => {
    commit(r.agent, { 'src/app.ts': 'fixed\n' })
    const { github, calls } = fakeGitHub({
      pulls: [{ number: 31, html_url: 'u' }],
      comments: [{ id: 5, body: MARKER, user: { login: 'someone' } }, { id: 6, body: `${MARKER}\nold`, user: { login: BOT } }],
    })
    await apply(options(PR, github))
    expect(calls.filter(c => c.method === 'PATCH').map(c => c.path)).toEqual(['/pulls/31', '/issues/comments/6'])
  })

  it('in a run started on the pull request: replies in its threads, labels the issue, and reports on the pull request', async () => {
    commit(r.agent, { 'src/app.ts': 'fixed\n' })
    const { github, calls } = fakeGitHub({ pulls: [{ number: 31, html_url: 'u' }], reviewComments: [{ id: 501 }, { id: 502, in_reply_to_id: 501 }, { id: 666 }] })
    const replies = [{ comment: 502, body: 'Added the date param.' }, { comment: 999, body: 'x' }, { comment: 666, body: 'y' }, { comment: 501, body: 'Again.' }]
    const applied = await apply({ ...options({ ...PR, replies }, github), report: 31 })
    expect(applied).toMatchObject({ ok: true, pullRequest: { number: 31 } })
    const writes = calls.filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path}`)
    expect(writes).toEqual([
      'PATCH /pulls/31',
      'POST /pulls/31/comments/501/replies',
      'POST /pulls/31/comments/666/replies',
      'DELETE /issues/12/labels/agent%3Afix',
      'DELETE /issues/12/labels/agent%3Afailed',
      'POST /issues/12/labels',
      'POST /issues/31/comments',
    ])
    expect(calls.find(c => c.path === '/pulls/31/comments/501/replies')?.body).toEqual({ body: 'Added the date param.' })
    const status = String((calls.at(-1)?.body as { body: string }).body)
    expect(status).not.toContain('Pull request: #31')
    expect(status).toContain('Replies not posted: comment 999: not a review comment of #31; comment 666: POST /pulls/31/comments/666/replies: 404 Not Found; comment 501: its thread has a reply already.')
  })

  it('replies after a comment outcome too, and only on an open pull request', async () => {
    const replies = [{ comment: 501, body: 'Not changed: the date is passed in line 12.' }]
    const open = fakeGitHub({ pulls: [{ number: 31, html_url: 'u' }], reviewComments: [{ id: 501 }] })
    expect(await apply({ ...options({ version: 1, outcome: 'comment', summary: 'Answered the review.', replies }, open.github), report: 31 })).toMatchObject({ ok: true })
    expect(open.calls.some(c => c.path === '/pulls/31/comments/501/replies')).toBe(true)

    const none = fakeGitHub()
    await apply(options({ version: 1, outcome: 'comment', summary: 'Answered.', replies }, none.github))
    expect(none.calls.some(c => c.path.endsWith('/replies'))).toBe(false)
    expect(String((none.calls.at(-1)?.body as { body: string }).body)).toContain('Replies not posted: 1 reply: no open pull request from agent/12-fix.')
  })

  it('rejects without pushing: a comment with the rules and agent:failed', async () => {
    commit(r.agent, { '.github/workflows/x.yml': 'on: push\n' })
    const { github, calls } = fakeGitHub({ comments: [{ id: 5, body: MARKER, user: { login: 'someone' } }] })
    const applied = await apply(options(PR, github))
    expect(applied.ok).toBe(false)
    expect(run(r.origin, 'branch', '--list', 'agent/*')).toBe('')
    expect(calls.map(c => `${c.method} ${c.path.split('?')[0]}`)).toEqual(['GET /issues/12/comments', 'POST /issues/12/comments', 'DELETE /issues/12/labels/agent%3Adone', 'POST /issues/12/labels'])
    const body = String((calls[1]?.body as { body: string }).body)
    expect(body).toMatch(/^<!-- c8y-ui-agent:status:fix -->\n\*\*The run's result was rejected/)
    expect(body).toContain('- `github`: .github/workflows/x.yml is protected')
    expect(body).toContain('The run\'s commit is kept in its artifact `c8y-ui-agent-result` for 30 days.')
    expect(calls[3]?.body).toEqual({ labels: [FAILED_LABEL] })
  })

  it('removes the label that started the run, also when it rejects the result', async () => {
    const { github, calls } = fakeGitHub()
    await apply({ ...options({ version: 1, outcome: 'comment', summary: 'Triaged.' }, github), playbook: 'triage', removeLabels: ['agent:triage'] })
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.path)).toEqual(['/issues/12/labels/agent%3Atriage', '/issues/12/labels/agent%3Afailed'])

    commit(r.agent, { '.github/workflows/x.yml': 'on: push\n' })
    const rejected = fakeGitHub()
    await apply({ ...options(PR, rejected.github), removeLabels: ['agent:fix'] })
    expect(rejected.calls.map(c => `${c.method} ${c.path.split('?')[0]}`)).toEqual(['GET /issues/12/comments', 'POST /issues/12/comments', 'DELETE /issues/12/labels/agent%3Afix', 'DELETE /issues/12/labels/agent%3Adone', 'POST /issues/12/labels'])
  })

  it('does not force-push over a branch that appeared after the check\'s checkout', async () => {
    commit(r.agent, { 'src/app.ts': 'fixed\n' })
    const seed = join(r.root, 'seed')
    const other = commit(seed, { 'src/other.ts': 'x\n' })
    run(seed, 'push', '--quiet', r.origin, 'HEAD:refs/heads/agent/12-fix')
    const { github, calls } = fakeGitHub()
    const applied = await apply(options(PR, github))
    expect(applied).toMatchObject({ ok: false, error: expect.stringMatching(/^git push failed/) })
    expect(run(r.origin, 'rev-parse', 'agent/12-fix')).toBe(other)
    expect(String((calls.find(c => c.method === 'POST' && c.path.endsWith('/comments'))?.body as { body: string }).body)).toContain('writing it failed')
    expect(calls.at(-1)?.body).toEqual({ labels: [FAILED_LABEL] })
  })

  it('adds agent:failed and removes agent:done for outcome failed', async () => {
    const { github, calls } = fakeGitHub()
    await apply(options({ version: 1, outcome: 'failed', summary: 'Could not reproduce.' }, github))
    expect(calls.filter(c => c.method === 'DELETE').map(c => c.path)).toEqual(['/issues/12/labels/agent%3Adone'])
    expect(calls.find(c => c.path === '/issues/12/labels')?.body).toEqual({ labels: [FAILED_LABEL] })
  })

  it('keeps one status comment per playbook, and leaves the comment of the older format alone', async () => {
    const triage = { id: 8, body: `${statusMarker('triage')}\nTriaged.`, user: { login: BOT } }
    const legacy = { id: 9, body: '<!-- c8y-ui-agent:status -->\nOld.', user: { login: BOT } }
    const fix = fakeGitHub({ comments: [triage, legacy] })
    await apply(options({ version: 1, outcome: 'failed', summary: 'Could not reproduce.' }, fix.github))
    expect(fix.calls.filter(c => c.path.includes('/comments')).map(c => `${c.method} ${c.path.split('?')[0]}`)).toEqual(['GET /issues/12/comments', 'POST /issues/12/comments'])

    const again = fakeGitHub({ comments: [triage, legacy] })
    await apply({ ...options({ version: 1, outcome: 'comment', summary: 'Triaged again.' }, again.github), playbook: 'triage' })
    expect(again.calls.find(c => c.method === 'PATCH')).toMatchObject({ path: '/issues/comments/8', body: { body: `${statusMarker('triage')}\nTriaged again.\n\n<sub>[Run](https://github.test/run/1)</sub>` } })
  })

  it('reports a run whose agent never started in one comment, and leaves the state labels alone', async () => {
    const old = { id: 10, body: `${NOT_STARTED_MARKER}\nno playbook hi`, user: { login: BOT } }
    const { github, calls } = fakeGitHub({ comments: [old] })
    const failed = { version: 1, outcome: 'failed', summary: '**The agent cannot run `please`:** no playbook please' }
    await apply({ ...options(failed, github), playbook: 'please', notStarted: true, removeLabels: ['agent:please'] })
    expect(calls.filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path}`)).toEqual(['DELETE /issues/12/labels/agent%3Aplease', 'PATCH /issues/comments/10'])
    expect(String((calls.at(-1)?.body as { body: string }).body)).toMatch(/^<!-- c8y-ui-agent:not-started -->\n\*\*The agent cannot run `please`/)
  })

  it('names the kept commits in a rejection only when there are some', () => {
    const violations = [{ rule: 'result', message: 'the run wrote no result.json' }]
    expect(rejection(violations)).toBe('**The run\'s result was rejected. Nothing was pushed.**\n\n- `result`: the run wrote no result.json')
    expect(rejection(violations, { commits: 3, runUrl: 'u' })).toContain('The run\'s 3 commits are kept in its artifact `c8y-ui-agent-result` for 30 days.\n\n<sub>[Run](u)</sub>')
  })

  it('fast-forwards the agent branch in a rework round, and accepts a re-run after the push', async () => {
    commit(r.agent, { 'src/app.ts': 'one\n' })
    run(r.agent, 'push', '--quiet', r.origin, 'HEAD:refs/heads/agent/12-fix')
    const branchHead = run(r.agent, 'rev-parse', 'HEAD')
    r.refresh()
    const head = commit(r.agent, { 'src/app.ts': 'two\n' })
    const { github } = fakeGitHub({ pulls: [{ number: 31, html_url: 'u' }] })
    const rework = { ...options(PR, github), base: branchHead }
    expect(await apply(rework)).toMatchObject({ ok: true, pullRequest: { number: 31 } })
    expect(run(r.origin, 'rev-parse', 'agent/12-fix')).toBe(head)
    // The pull request call failed after the push; the job runs again on a fresh checkout.
    r.refresh()
    expect(await apply({ ...rework, dir: r.fresh })).toMatchObject({ ok: true })
  })

  it('replaces a stale agent branch with a new pull request, unless it moved or its pull request was reopened', async () => {
    commit(r.agent, { 'src/app.ts': 'rejected\n' })
    run(r.agent, 'push', '--quiet', r.origin, 'HEAD:refs/heads/agent/12-fix')
    const stale = run(r.agent, 'rev-parse', 'HEAD')
    run(r.agent, 'reset', '--quiet', '--hard', r.base)
    r.refresh()
    const head = commit(r.agent, { 'src/app.ts': 'fresh\n' })

    const reopened = fakeGitHub({ pulls: [{ number: 31, html_url: 'u' }] })
    expect(await apply({ ...options(PR, reopened.github), stale })).toMatchObject({ ok: false, report: { violations: [{ rule: 'base', message: expect.stringContaining('#31 from agent/12-fix was reopened') }] } })
    expect(run(r.origin, 'rev-parse', 'agent/12-fix')).toBe(stale)

    // The branch moved after the apply job's checkout: the lease fails, the branch stays.
    const seed = join(r.root, 'seed')
    run(seed, 'fetch', '--quiet', r.origin, 'agent/12-fix')
    run(seed, 'checkout', '--quiet', 'FETCH_HEAD')
    const moved = commit(seed, { 'src/other.ts': 'x\n' })
    run(seed, 'push', '--quiet', r.origin, 'HEAD:refs/heads/agent/12-fix')
    const late = fakeGitHub()
    expect(await apply({ ...options(PR, late.github), stale })).toMatchObject({ ok: false, error: expect.stringMatching(/^git push failed/) })
    expect(run(r.origin, 'rev-parse', 'agent/12-fix')).toBe(moved)

    run(seed, 'push', '--quiet', '--force', r.origin, `${stale}:refs/heads/agent/12-fix`)
    const { github, calls } = fakeGitHub()
    expect(await apply({ ...options(PR, github), stale })).toMatchObject({ ok: true, pullRequest: { number: 40 } })
    expect(run(r.origin, 'rev-parse', 'agent/12-fix')).toBe(head)
    expect(calls.find(c => c.method === 'POST' && c.path === '/pulls')?.body).toMatchObject({ head: 'agent/12-fix', base: 'main' })
  })

  it('creates the branch when the stale branch was deleted after the check\'s checkout', async () => {
    commit(r.agent, { 'src/app.ts': 'rejected\n' })
    run(r.agent, 'push', '--quiet', r.origin, 'HEAD:refs/heads/agent/12-fix')
    const stale = run(r.agent, 'rev-parse', 'HEAD')
    run(r.agent, 'reset', '--quiet', '--hard', r.base)
    r.refresh()
    const head = commit(r.agent, { 'src/app.ts': 'fresh\n' })
    run(r.origin, 'update-ref', '-d', 'refs/heads/agent/12-fix')
    const { github } = fakeGitHub()
    expect(await apply({ ...options(PR, github), stale })).toMatchObject({ ok: true, pullRequest: { number: 40 } })
    expect(run(r.origin, 'rev-parse', 'agent/12-fix')).toBe(head)
  })

  it('keeps .c8y-agent/ changes of the setup playbook out of a pull request that is not a draft', async () => {
    commit(r.agent, { '.c8y-agent/playbooks/x.md': 'x\n' })
    const result = { ...PR, pullRequest: { ...PR.pullRequest, draft: true } }
    const { github, calls } = fakeGitHub({ pulls: [{ number: 31, html_url: 'u', draft: false }] })
    const applied = await apply({ ...options(result, github), playbook: 'setup' })
    expect(applied.ok).toBe(false)
    expect(applied.report.violations.map(v => v.message)).toEqual(['.c8y-agent/playbooks/x.md is protected: pull request #31 is not a draft'])
    expect(run(r.origin, 'branch', '--list', 'agent/*')).toBe('')
    expect(calls.at(-1)?.body).toEqual({ labels: [FAILED_LABEL] })
  })

  it('finds the status comment on a later page', async () => {
    const comments = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, body: 'x', user: { login: 'someone' } }))
    comments[120] = { id: 121, body: MARKER, user: { login: BOT } }
    const { github, calls } = fakeGitHub({ comments })
    await apply(options({ version: 1, outcome: 'comment', summary: 'Triage.' }, github))
    expect(calls.filter(c => c.method === 'GET').map(c => c.path)).toEqual(['/issues/12/comments?per_page=100&page=1', '/issues/12/comments?per_page=100&page=2'])
    expect(calls.find(c => c.method === 'PATCH')?.path).toBe('/issues/comments/121')
  })

  it('reports a failed write after the push, and keeps going when even that fails', async () => {
    commit(r.agent, { 'src/app.ts': 'fixed\n' })
    const { github } = fakeGitHub()
    github.createPullRequest = () => Promise.reject(new Error('POST /pulls: 422 Validation Failed'))
    github.createComment = () => Promise.reject(new Error('POST /issues/12/comments: 502'))
    const applied = await apply(options(PR, github))
    expect(applied).toEqual(expect.objectContaining({ ok: false, error: 'POST /pulls: 422 Validation Failed' }))
    expect(applied.comment).toBeUndefined()
  })
})

describe('pushEnv', () => {
  it('passes the token as an HTTP header for the remote\'s origin only', () => {
    expect(pushEnv('https://github.com/o/r.git', 't')).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from('x-access-token:t').toString('base64')}`,
    })
    expect(pushEnv('/tmp/origin.git', 't')).toEqual({})
  })
})
