import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bundle, WIP_MESSAGE } from '../src/bundle'
import { BUNDLE_LIMITS, check, missingResult, UsageError } from '../src/check'
import type { CheckOptions } from '../src/check'
import { commit, repos, run, write } from './repo'
import type { Repos } from './repo'

const PR = { version: 1, outcome: 'pull-request', summary: 'Fixed.', pullRequest: { title: 'fix: x', body: 'Body' } }

let r: Repos
beforeEach(() => {
  r = repos({ 'src/app.ts': 'export {}\n', '.c8y-agent/config.yml': 'protect:\n  - src/generated/\n' })
})
afterEach(() => r.cleanup())

/** The agent's result and bundle, then the check in the fresh checkout. */
function agentRun(result: unknown, options: Partial<CheckOptions> = {}): ReturnType<typeof check> {
  const resultFile = join(r.root, 'result.json')
  writeFileSync(resultFile, JSON.stringify(result))
  const bundled = bundle({ dir: r.agent, base: options.base ?? r.base, file: join(r.root, 'agent.bundle') })
  return check({ dir: r.fresh, resultFile, bundleFile: bundled.file, base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix', ...options })
}

const rules = (report: ReturnType<typeof check>): string[] => report.violations.map(v => v.rule)

describe('check', () => {
  it('passes a pull request with commits from the base', () => {
    commit(r.agent, { 'src/app.ts': 'export const a = 1\n' })
    const head = commit(r.agent, { 'test/a.cy.ts': 'it()\n' })
    const report = agentRun(PR)
    expect(report).toMatchObject({ ok: true, violations: [], branch: 'agent/12-fix', head, commits: 2, files: ['src/app.ts', 'test/a.cy.ts'] })
  })

  it('passes a comment without commits, and reports a missing result', () => {
    expect(agentRun({ version: 1, outcome: 'comment', summary: 'Triage.' }).ok).toBe(true)
    const report = check({ dir: r.fresh, resultFile: join(r.root, 'none.json'), base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix' })
    expect(report.violations).toEqual([{ rule: 'result', message: 'the run wrote no result.json' }])
    const stopped = check({ dir: r.fresh, resultFile: join(r.root, 'none.json'), base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix', agent: { exit: 124, timeoutMinutes: 60 } })
    expect(stopped.violations[0]?.message).toMatch(/^the agent was stopped at the time limit of 60 minutes/)
  })

  it('says why result.json is missing, as far as the agent\'s step tells', () => {
    expect(missingResult()).toBe('the run wrote no result.json')
    expect(missingResult({ exit: 0 })).toBe('the run wrote no result.json')
    expect(missingResult({ exit: 124, timeoutMinutes: 60, budgetUsd: 10 })).toBe('the agent was stopped at the time limit of 60 minutes (timeout-minutes) before it wrote result.json: split the task into smaller ones, or raise timeout-minutes in the calling workflow')
    expect(missingResult({ exit: 137, seconds: 3570, timeoutMinutes: 60 })).toMatch(/^the agent was stopped at the time limit of 60 minutes/)
    expect(missingResult({ exit: 137, seconds: 700, timeoutMinutes: 60 })).toBe('the agent was killed (exit code 137) before it wrote result.json, for example because the runner ran out of memory')
    expect(missingResult({ exit: 137 })).toMatch(/^the agent was killed/)
    expect(missingResult({ exit: 1, result: 'error_max_budget_usd', budgetUsd: 10 })).toBe('the agent reached the budget of 10 USD (max-budget-usd) before it wrote result.json: split the task into smaller ones, or raise max-budget-usd in the calling workflow')
    expect(missingResult({ exit: 1, result: 'error_max_turns' })).toBe('the agent reached its turn limit before it wrote result.json')
    expect(missingResult({ exit: 1, result: 'error_during_execution' })).toBe('the agent exited with code 1 before it wrote result.json')
  })

  it('ties the outcome to the commits', () => {
    expect(agentRun(PR).violations.map(v => v.message)).toEqual(['outcome pull-request, but the run made no commits'])
    commit(r.agent, { 'src/app.ts': 'x\n' })
    expect(agentRun({ version: 1, outcome: 'comment', summary: 's' }).violations.map(v => v.message))
      .toEqual(['outcome comment, but the run made 1 commit(s): use outcome pull-request, or drop the commits'])
  })

  it('allows no pull request for a playbook whose result is the status comment', () => {
    commit(r.agent, { 'src/app.ts': 'x\n' })
    expect(agentRun(PR, { playbook: 'triage', playbookResult: 'comment' }).violations.map(v => v.message))
      .toEqual(['outcome pull-request, but the playbook triage answers with the status comment only'])
    expect(agentRun(PR, { playbookResult: 'pull-request' }).ok).toBe(true)
  })

  it('rejects protected paths, deletions and renames included, and the protect list of the default branch', () => {
    commit(r.agent, { '.github/workflows/x.yml': 'on: push\n', 'src/generated/a.ts': 'x\n' })
    run(r.agent, 'mv', 'src/app.ts', 'AGENTS.md')
    run(r.agent, 'commit', '--quiet', '-am', 'rename')
    const report = agentRun(PR)
    expect(report.violations.map(v => `${v.rule} ${v.file}`)).toEqual([
      'github .github/workflows/x.yml',
      'agent-instructions AGENTS.md',
      'protect src/generated/a.ts',
    ])
    expect(report.files).toContain('src/app.ts')
  })

  it('checks the paths of every commit, not only the net change', () => {
    commit(r.agent, { '.github/workflows/x.yml': 'on: push\n' })
    run(r.agent, 'rm', '--quiet', '.github/workflows/x.yml')
    run(r.agent, 'commit', '--quiet', '-m', 'remove')
    commit(r.agent, { 'src/app.ts': 'x\n' })
    const report = agentRun(PR)
    expect(report.files).toEqual(['.github/workflows/x.yml', 'src/app.ts'])
    expect(rules(report)).toEqual(['github'])
  })

  it('rejects commits that skip CI', () => {
    commit(r.agent, { 'src/app.ts': 'x\n' }, 'fix: x [skip ci]')
    commit(r.agent, { 'src/app.ts': 'y\n' }, 'fix: y\n\nskip-checks: true')
    expect(agentRun(PR).violations.map(v => v.message)).toEqual([
      expect.stringMatching(/^commit [0-9a-f]{12} tells GitHub Actions to skip CI/),
      expect.stringMatching(/^commit [0-9a-f]{12} tells GitHub Actions to skip CI/),
    ])
  })

  it('reports a result.json that is not a file', () => {
    const report = check({ dir: r.fresh, resultFile: r.root, base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix' })
    expect(report.violations).toEqual([{ rule: 'result', message: 'the run wrote no result.json' }])
  })

  it('reads protect from the default branch, not from the agent\'s commits', () => {
    commit(r.agent, { '.c8y-agent/config.yml': 'protect: []\n', 'src/generated/a.ts': 'x\n' })
    expect(rules(agentRun(PR))).toEqual(['agent-config', 'protect'])
  })

  it('lets the setup playbook change .c8y-agent/ in a draft only', () => {
    commit(r.agent, { '.c8y-agent/playbooks/x.md': '---\ndescription: x\n---\n' })
    expect(agentRun({ ...PR, pullRequest: { ...PR.pullRequest, draft: true } }, { playbook: 'setup' }).ok).toBe(true)
    expect(rules(agentRun(PR, { playbook: 'setup' }))).toEqual(['agent-config'])
  })

  it('fails closed on an unreadable protect list', () => {
    const seed = join(r.root, 'seed')
    commit(seed, { '.c8y-agent/config.yml': 'protect: [\n' })
    run(seed, 'push', '--quiet', r.origin, 'main')
    r.refresh()
    expect(rules(agentRun({ version: 1, outcome: 'comment', summary: 's' }))).toEqual(['config'])
  })

  it('rejects merge commits', () => {
    run(r.agent, 'checkout', '--quiet', '-b', 'side')
    commit(r.agent, { 'src/b.ts': 'b\n' })
    run(r.agent, 'checkout', '--quiet', 'main')
    commit(r.agent, { 'src/c.ts': 'c\n' })
    run(r.agent, 'merge', '--quiet', '--no-edit', 'side')
    expect(agentRun(PR).violations[0]?.message).toMatch(/^the bundle has merge commits/)
  })

  it('rejects a base that is not on the default branch, and a bundle from another base', () => {
    run(r.agent, 'checkout', '--quiet', '--orphan', 'other')
    const other = commit(r.agent, { 'x.ts': 'x\n' })
    run(join(r.root, 'agent'), 'push', '--quiet', r.origin, 'other')
    r.refresh()
    commit(r.agent, { 'y.ts': 'y\n' })
    const report = agentRun(PR, { base: other })
    expect(report.violations.map(v => v.message)).toEqual([`the base ${other.slice(0, 12)} is not on main`])

    // The bundle starts from `other`; the workflow says the run started from main.
    const mismatch = check({ dir: r.fresh, resultFile: join(r.root, 'result.json'), bundleFile: join(r.root, 'agent.bundle'), base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix' })
    expect(mismatch.violations[0]?.message).toMatch(/^the bundle's commits do not start from the base/)
  })

  it('rejects a bundle whose prerequisites the repository lacks', () => {
    const elsewhere = repos()
    try {
      commit(elsewhere.agent, { 'z.ts': 'z\n' })
      const file = bundle({ dir: elsewhere.agent, base: elsewhere.base, file: join(r.root, 'agent.bundle') }).file
      writeFileSync(join(r.root, 'result.json'), JSON.stringify(PR))
      const report = check({ dir: r.fresh, resultFile: join(r.root, 'result.json'), bundleFile: file, base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix' })
      expect(report.violations[0]?.message).toMatch(/^the bundle does not apply to this repository/)
    }
    finally {
      elsewhere.cleanup()
    }
  })

  it('requires the base to be the agent branch\'s head in a rework round', () => {
    commit(r.agent, { 'src/app.ts': 'one\n' })
    run(r.agent, 'push', '--quiet', r.origin, 'HEAD:refs/heads/agent/12-fix')
    const branchHead = run(r.agent, 'rev-parse', 'HEAD')
    r.refresh()
    commit(r.agent, { 'src/app.ts': 'two\n' })
    expect(agentRun(PR, { base: branchHead }).ok).toBe(true)
    expect(agentRun(PR, { base: r.base }).violations[0]?.message).toBe(`agent/12-fix is at ${branchHead.slice(0, 12)}, not at the base ${r.base.slice(0, 12)} the run started from`)
  })

  it('replaces a stale agent branch from the default branch, only while it is at the stale head', () => {
    commit(r.agent, { 'src/app.ts': 'rejected\n' })
    run(r.agent, 'push', '--quiet', r.origin, 'HEAD:refs/heads/agent/12-fix')
    const stale = run(r.agent, 'rev-parse', 'HEAD')
    run(r.agent, 'reset', '--quiet', '--hard', r.base)
    r.refresh()
    commit(r.agent, { 'src/app.ts': 'fresh\n' })
    expect(agentRun(PR, { stale })).toMatchObject({ ok: true, replaces: stale, commits: 1 })
    // Without the stale head, the branch is a rework round's, and the base does not match it.
    expect(rules(agentRun(PR))).toEqual(['base'])
    const other = 'c'.repeat(40)
    expect(agentRun(PR, { stale: other }).violations.map(v => v.message)).toEqual([`agent/12-fix is at ${stale.slice(0, 12)}, not at the stale head ${other.slice(0, 12)} the run replaces`])
    // A replacement starts from the default branch, never from the stale branch.
    run(r.agent, 'reset', '--quiet', '--hard', stale)
    commit(r.agent, { 'src/app.ts': 'continued\n' })
    expect(agentRun(PR, { base: stale, stale }).violations.map(v => v.message)).toEqual([`the base ${stale.slice(0, 12)} is not on main`])
  })

  it('replaces nothing when the stale branch is gone', () => {
    commit(r.agent, { 'src/app.ts': 'fresh\n' })
    const report = agentRun(PR, { stale: 'c'.repeat(40) })
    expect(report.ok).toBe(true)
    expect(report.replaces).toBeUndefined()
  })

  it('rejects a commit that adds the pulled world, at its path or any other', () => {
    const world = '{"managedObjects":[]}\n'
    const blob = execFileSync('git', ['hash-object', '--stdin'], { input: world, encoding: 'utf8' }).trim()
    commit(r.agent, { 'src/app.ts': 'fixed\n' })
    expect(agentRun(PR, { world: { file: 'test/mock/w.json', blob } }).ok).toBe(true)
    commit(r.agent, { 'test/mock/w.json': world, 'test/fixtures/copy.json': world })
    const report = agentRun(PR, { world: { file: 'test/mock/w.json', blob } })
    expect(report.violations.filter(v => v.rule === 'world').map(v => v.file)).toEqual(['test/mock/w.json', 'test/fixtures/copy.json'])
  })

  it('throws on invalid workflow inputs', () => {
    const base = { dir: r.fresh, resultFile: 'x', base: r.base, defaultBranch: 'main', number: 1, playbook: 'fix' }
    expect(() => check({ ...base, number: 0 })).toThrow(UsageError)
    expect(() => check({ ...base, playbook: '../x' })).toThrow(UsageError)
    expect(() => check({ ...base, base: 'main' })).toThrow(UsageError)
    expect(() => check({ ...base, stale: 'HEAD' })).toThrow(UsageError)
    expect(() => check({ ...base, playbookResult: 'review' as 'comment' })).toThrow(UsageError)
    expect(() => check({ ...base, defaultBranch: 'gone' })).toThrow(/origin\/gone is not in the checkout/)
  })

  it('limits the commits and the heads of a bundle', () => {
    for (let i = 0; i < 51; i++)
      commit(r.agent, { 'src/app.ts': `${i}\n` })
    expect(agentRun(PR).violations.map(v => v.message)).toEqual(['the bundle has 51 commits, at most 50'])

    run(r.agent, 'branch', 'second')
    run(r.agent, 'bundle', 'create', '--quiet', join(r.root, 'two.bundle'), 'main', 'second', `^${r.base}`)
    const report = check({ dir: r.fresh, resultFile: join(r.root, 'result.json'), bundleFile: join(r.root, 'two.bundle'), base: r.base, defaultBranch: 'main', number: 12, playbook: 'fix' })
    expect(report.violations.map(v => v.message)).toContain('the bundle must have one head, not 2')
  })
})

describe('bundle', () => {
  it('writes no bundle without commits and lists uncommitted files', () => {
    write(r.agent, { 'loose.ts': 'x\n' })
    const bundled = bundle({ dir: r.agent, base: r.base, file: join(r.root, 'b.bundle') })
    expect(bundled).toMatchObject({ commits: 0, uncommitted: ['loose.ts'] })
    expect(bundled.file).toBeUndefined()
  })

  it('with wip, commits the changes to tracked files and leaves untracked files out', () => {
    // As the workflow's prepare step does: the identity is in the checkout's configuration.
    run(r.agent, 'config', 'user.name', 'c8y-ui-agent[bot]')
    run(r.agent, 'config', 'user.email', 'c8y-ui-agent[bot]@users.noreply.github.com')
    commit(r.agent, { 'src/app.ts': 'one\n' })
    write(r.agent, { 'src/app.ts': 'two\n', 'dist/out.js': 'x\n' })
    const bundled = bundle({ dir: r.agent, base: r.base, file: join(r.root, 'b.bundle'), wip: true })
    expect(bundled).toMatchObject({ commits: 2, uncommitted: ['dist/out.js'], wip: { committed: true } })
    expect(run(r.agent, 'log', '-1', '--format=%s')).toBe(WIP_MESSAGE)
    expect(run(r.agent, 'show', '--name-only', '--format=', 'HEAD')).toBe('src/app.ts')
    expect(bundled.head).toBe(run(r.agent, 'rev-parse', 'HEAD'))

    const clean = bundle({ dir: r.agent, base: r.base, file: join(r.root, 'c.bundle'), wip: true })
    expect(clean).toMatchObject({ commits: 2, wip: { committed: false, reason: 'no changes to tracked files' } })
  })

  it('with wip, reports a commit that git refuses instead of failing', () => {
    // A git command that timeout killed leaves its lock behind.
    write(r.agent, { 'src/app.ts': 'two\n', '.git/index.lock': '' })
    const bundled = bundle({ dir: r.agent, base: r.base, file: join(r.root, 'b.bundle'), wip: true })
    expect(bundled).toMatchObject({ commits: 0, uncommitted: ['src/app.ts'], wip: { committed: false } })
  })

  it('with wip, makes no commit past the bundle\'s commit limit', () => {
    for (let i = 0; i < BUNDLE_LIMITS.commits; i++)
      commit(r.agent, { 'src/app.ts': `${i}\n` })
    write(r.agent, { 'src/app.ts': 'more\n' })
    const bundled = bundle({ dir: r.agent, base: r.base, file: join(r.root, 'b.bundle'), wip: true })
    expect(bundled).toMatchObject({ commits: BUNDLE_LIMITS.commits, uncommitted: ['src/app.ts'], wip: { committed: false, reason: `the run has ${BUNDLE_LIMITS.commits} commits, the most a bundle may hold` } })
  })
})
