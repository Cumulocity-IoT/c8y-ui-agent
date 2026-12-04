import type { GapRecord } from '@cumulocity-iot/ui-sdk'
import { describe, expect, it } from 'vitest'
import { baseFailures, evaluate, evaluateRepair } from '../src/evaluate'
import { testId } from '../src/tests'
import type { TestResult, TestRun } from '../src/tests'

const SPEC = 'cypress/e2e/a.cy.ts'
const ID = testId(SPEC, ['A', 'shows the fix'])
const OTHER = testId(SPEC, ['A', 'still works'])

const test = (title: string, result: Partial<TestResult> = {}): TestResult =>
  ({ id: testId(SPEC, ['A', title]), spec: SPEC, title: ['A', title], state: 'passed', ...result })
const failed = (title: string, result: Partial<TestResult> = {}): TestResult =>
  test(title, { state: 'failed', failedIn: 'test', error: 'expected', ...result })
const run = (label: string, tests: TestResult[], extra: Partial<TestRun> = {}): TestRun =>
  ({ label, runner: 'cypress', outcome: 'completed', exitCode: tests.some(t => t.state === 'failed') ? 1 : 0, tests, gaps: [], ...extra })
const gap = (extra: Partial<GapRecord> = {}): GapRecord =>
  ({ kind: 'unknown-endpoint', method: 'GET', path: '/x', status: 404, count: 1, firstAt: 0, lastAt: 0, expected: false, ...extra })

const passing = [test('shows the fix'), test('still works')]
const O = { specs: [SPEC] }

describe('evaluate', () => {
  it('proves a test that fails on the base in its body and passes twice on the change', () => {
    const result = evaluate(run('base', [failed('shows the fix'), test('still works')]), [run('change 1', passing), run('change 2', passing)], O)
    expect(result.verdict).toBe('regression')
    expect(result.proving).toEqual([ID])
    expect(result.tests.find(t => t.id === OTHER)?.reason).toBe('passes on the base commit: proves nothing')
  })

  it('does not count a failure in a hook', () => {
    const result = evaluate(run('base', [failed('shows the fix', { failedIn: 'hook', hook: 'before each' }), test('still works')]), [run('change 1', passing), run('change 2', passing)], O)
    expect(result.verdict).toBe('not-proven')
    expect(result.tests[0]?.reason).toContain('before each hook')
  })

  it('does not count tests that pass on the base', () => {
    const result = evaluate(run('base', passing), [run('change 1', passing)], O)
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toEqual(['no test fails on the base commit in its own body and passes on the change'])
  })

  it('returns the unexpected gaps of every run with not-proven, one per run and gap', () => {
    const same = gap({ tests: [ID] })
    const other = gap({ path: '/y' })
    const result = evaluate(run('base', passing, { gaps: [same] }), [run('change 1', passing, { gaps: [same, other, gap({ expected: true })] })], O)
    expect(result.verdict).toBe('not-proven')
    expect(result.gaps).toEqual([same, same, other])
  })

  it('requires every test to pass on the change', () => {
    const result = evaluate(run('base', [failed('shows the fix'), test('still works')]), [run('change 1', [test('shows the fix'), failed('still works')]), run('change 2', [test('shows the fix'), failed('still works')])], O)
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toContain(`${OTHER}: fails on the change`)
  })

  it('reports a test that passes only once, or only on a retry, as flaky', () => {
    const flaky = evaluate(run('base', [failed('shows the fix')]), [run('change 1', [test('shows the fix')]), run('change 2', [failed('shows the fix')])], O)
    expect(flaky.verdict).toBe('not-proven')
    expect(flaky.reasons[0]).toBe(`${ID}: flaky on the change (passed, failed)`)
    const retried = evaluate(run('base', [failed('shows the fix')]), [run('change 1', [test('shows the fix', { attempts: 2 })]), run('change 2', [test('shows the fix')])], O)
    expect(retried.verdict).toBe('not-proven')
    expect(retried.reasons[0]).toContain('passed on attempt 2')
  })

  it('counts a test that the change adds to an existing spec', () => {
    const result = evaluate(run('base', [test('still works')]), [run('change 1', passing), run('change 2', passing)], { ...O, tests: [ID] })
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toEqual([`${ID}: not run on the base commit`])
  })

  it('requires every named test to prove the change', () => {
    const base = run('base', [failed('shows the fix'), test('still works')])
    expect(evaluate(base, [run('change 1', passing), run('change 2', passing)], { ...O, tests: [ID] }).verdict).toBe('regression')
    const result = evaluate(base, [run('change 1', passing), run('change 2', passing)], { ...O, tests: [ID, OTHER] })
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toEqual([`${OTHER}: passes on the base commit: proves nothing`])
  })

  it('rejects a named test that did not run', () => {
    const result = evaluate(run('base', [failed('shows the fix')]), [run('change 1', [test('shows the fix')])], { ...O, tests: ['A › typo'] })
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons[0]).toContain('A › typo: no such test')
  })

  it('is inconclusive when a run did not complete', () => {
    const result = evaluate(run('base', [], { outcome: 'build-failed', error: 'ERROR in x.ts' }), [run('change 1', passing)], O)
    expect(result.verdict).toBe('inconclusive')
    expect(result.reasons).toEqual(['base: the build failed: ERROR in x.ts'])
  })

  it('limits the evidence to observed when a gap touches a proving test', () => {
    const base = run('base', [failed('shows the fix'), test('still works')], { gaps: [gap({ tests: [ID] })] })
    const result = evaluate(base, [run('change 1', passing), run('change 2', passing)], O)
    expect(result.verdict).toBe('observed')
    expect(result.gaps).toHaveLength(1)
  })

  it('limits the evidence to observed with gaps the report attributes to no test', () => {
    const base = run('base', [failed('shows the fix')], { gaps: [gap()] })
    const result = evaluate(base, [run('change 1', [test('shows the fix')]), run('change 2', [test('shows the fix')])], O)
    expect(result.verdict).toBe('observed')
    expect(result.reasons).toEqual(['the emulator could not answer requests of the tested specs (see gaps): a gap may explain the outcome'])
  })

  it('limits the evidence to observed when a gap concerns another test of a tested spec', () => {
    const base = run('base', [failed('shows the fix'), test('still works')], { gaps: [gap({ tests: [OTHER] })] })
    const result = evaluate(base, [run('change 1', passing), run('change 2', passing)], O)
    expect(result.verdict).toBe('observed')
  })

  it('counts a gap whose test names no tested spec: the names may differ from the reporter\'s', () => {
    const elsewhere = gap({ tests: [testId('test/cypress/e2e/a.cy.ts', ['A', 'shows the fix'])] })
    const change = run('change 2', passing, { gaps: [elsewhere] })
    const result = evaluate(run('base', [failed('shows the fix'), test('still works')]), [run('change 1', passing), change], O)
    expect(result.verdict).toBe('observed')
    expect(result.gaps).toEqual([elsewhere])
  })

  it('ignores expected gaps', () => {
    const base = run('base', [failed('shows the fix'), test('still works')], { gaps: [gap({ expected: true })] })
    const result = evaluate(base, [run('change 1', passing), run('change 2', passing)], O)
    expect(result.verdict).toBe('regression')
    expect(result.gaps).toEqual([])
  })

  it('requires results from every spec in every change run', () => {
    const other = 'cypress/e2e/b.cy.ts'
    const result = evaluate(run('base', [failed('shows the fix')]), [run('change 1', [test('shows the fix')], { exitCode: 1 }), run('change 2', [test('shows the fix')], { exitCode: 1 })], { specs: [SPEC, other] })
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toEqual([
      `${other}: no test results in change 1 (the spec did not load, or has no tests)`,
      'change 1: Cypress counted 1 failure(s) without a failed test: a spec did not load or ended early (see log)',
      `${other}: no test results in change 2 (the spec did not load, or has no tests)`,
      'change 2: Cypress counted 1 failure(s) without a failed test: a spec did not load or ended early (see log)',
    ])
  })

  it('takes Playwright\'s exit code as one failure, whatever the number of failed tests', () => {
    const playwright = (label: string, tests: TestResult[], exitCode: number): TestRun => run(label, tests, { runner: 'playwright', exitCode })
    const base = playwright('base', [failed('shows the fix'), failed('still works')], 1)
    expect(evaluate(base, [playwright('change 1', passing, 0), playwright('change 2', passing, 0)], O).verdict).toBe('regression')
    expect(evaluate(base, [playwright('change 1', passing, 1)], O).reasons).toContain('change 1: Playwright exited with code 1 without a failed test: a spec did not load or the run ended early (see log)')
    const two = [failed('shows the fix'), failed('still works')]
    expect(evaluate(base, [playwright('change 1', two, 1)], O).reasons.some(reason => reason.includes('without a failed test'))).toBe(false)
  })

  it('reports a named test that did not run once', () => {
    const result = evaluate(run('base', [failed('shows the fix')]), [run('change 1', [test('shows the fix')])], { ...O, tests: [ID, 'A › typo'] })
    expect(result.reasons.filter(r => r.startsWith('A › typo'))).toHaveLength(1)
  })
})

describe('evaluateRepair', () => {
  const OTHER_SPEC = 'cypress/e2e/b.cy.ts'
  const R = { specs: [SPEC], baseSpecs: [SPEC] }
  const twice = (tests: TestResult[], extra: Partial<TestRun> = {}): TestRun[] => [run('change 1', tests, extra), run('change 2', tests, extra)]

  it('proves a repair: a test fails on the base and passes twice on the change, none lost', () => {
    const result = evaluateRepair(run('base', [failed('shows the fix'), test('still works')]), twice(passing), R)
    expect(result.verdict).toBe('repair')
    expect(result.proving).toEqual([ID])
    expect(result.baseFailures).toEqual([`${ID}: failed`])
    expect(result.tests.find(t => t.id === OTHER)?.reason).toBe('passed on the base commit: repairs nothing')
  })

  it('counts a failure in a hook on the base, unlike a regression', () => {
    const base = run('base', [failed('shows the fix', { failedIn: 'hook', hook: 'before each' }), test('still works')])
    expect(evaluate(base, twice(passing), O).verdict).toBe('not-proven')
    const result = evaluateRepair(base, twice(passing), R)
    expect(result.verdict).toBe('repair')
    expect(result.baseFailures).toEqual([`${ID}: failed in before each hook`])
  })

  it('counts a spec that reports no tests on the base, and a run that ended early', () => {
    const base = run('base', [test('shows the fix'), test('still works')], { exitCode: 1 })
    const other = (title: string): TestResult => ({ ...test(title), id: testId(OTHER_SPEC, ['B', title]), spec: OTHER_SPEC, title: ['B', title] })
    const result = evaluateRepair(base, twice([...passing, other('loads now')]), { specs: [SPEC, OTHER_SPEC], baseSpecs: [SPEC, OTHER_SPEC] })
    expect(result.verdict).toBe('repair')
    expect(result.baseFailures).toEqual([
      `${OTHER_SPEC}: no test results (the spec did not load, or the run ended before it)`,
      'Cypress counted 1 failure(s) without a failed test: a spec did not load or ended early (see log)',
    ])
    expect(result.tests.find(t => t.spec === OTHER_SPEC)?.reason).toBe('not run on the base commit')
  })

  it('counts a base run that failed without results, but not one that did not build', () => {
    const crashed: TestRun = { label: 'base', runner: 'cypress', outcome: 'error', tests: [], gaps: [], error: 'Cypress reported no tests' }
    expect(evaluateRepair(crashed, twice(passing), R)).toMatchObject({ verdict: 'repair', baseFailures: ['the run failed: Cypress reported no tests'] })
    const broken: TestRun = { ...crashed, outcome: 'build-failed', error: 'Failed to compile' }
    expect(evaluateRepair(broken, twice(passing), R)).toMatchObject({ verdict: 'inconclusive', reasons: ['base: the build failed: Failed to compile'] })
  })

  it('has nothing to repair when the base passes', () => {
    const result = evaluateRepair(run('base', passing), twice(passing), R)
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toEqual(['the base\'s own tests pass: nothing to repair'])
    expect(baseFailures(run('base', passing), [SPEC])).toEqual([])
  })

  it('rejects a removed or renamed test', () => {
    const result = evaluateRepair(run('base', [failed('shows the fix'), test('still works')]), twice([test('shows the fix'), test('still works, renamed')]), R)
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toEqual([`${OTHER}: on the base, missing on the change: removed or renamed`])
  })

  it('rejects a test that ran on the base and is pending or skipped on the change', () => {
    const result = evaluateRepair(run('base', [failed('shows the fix'), test('still works')]), twice([test('shows the fix'), test('still works', { state: 'pending' })]), R)
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons).toEqual([
      `${OTHER}: ran on the base, pending, pending on the change: no longer runs`,
      'change 1: 1 pending or skipped tests, the base 0',
      'change 2: 1 pending or skipped tests, the base 0',
    ])
  })

  it('keeps a test that was pending on the base pending', () => {
    const result = evaluateRepair(run('base', [failed('shows the fix'), test('still works', { state: 'pending' })]), twice([test('shows the fix'), test('still works', { state: 'pending' })]), R)
    expect(result.verdict).toBe('repair')
  })

  it('requires every test to pass in every change run on the first attempt', () => {
    const base = run('base', [failed('shows the fix')])
    expect(evaluateRepair(base, [run('change 1', [test('shows the fix')]), run('change 2', [failed('shows the fix')])], R).reasons).toEqual([`${ID}: flaky on the change (passed, failed)`])
    expect(evaluateRepair(base, twice([test('shows the fix', { attempts: 2 })]), R).verdict).toBe('not-proven')
    expect(evaluateRepair(base, twice([failed('shows the fix')]), R).reasons).toEqual([`${ID}: fails on the change`])
  })

  it('requires every change run to complete and every spec to report tests there', () => {
    const base = run('base', [failed('shows the fix')])
    const error: TestRun = { label: 'change 1', runner: 'cypress', outcome: 'error', tests: [], gaps: [], error: 'boom' }
    expect(evaluateRepair(base, [error], R)).toMatchObject({ verdict: 'inconclusive', reasons: ['change 1: the run failed: boom'] })
    expect(evaluateRepair(base, twice([test('shows the fix')]), { specs: [SPEC, OTHER_SPEC], baseSpecs: [SPEC] }).reasons)
      .toContain(`${OTHER_SPEC}: no test results in change 1 (the spec did not load, or has no tests)`)
  })

  it('limits the evidence to observed with an unexpected gap, and ignores expected ones', () => {
    const base = run('base', [failed('shows the fix')], { gaps: [gap()] })
    expect(evaluateRepair(base, twice([test('shows the fix')]), R).verdict).toBe('observed')
    const expected = run('base', [failed('shows the fix')], { gaps: [gap({ expected: true })] })
    expect(evaluateRepair(expected, twice([test('shows the fix')]), R).verdict).toBe('repair')
  })

  it('rejects a named test that did not run on the change', () => {
    const result = evaluateRepair(run('base', [failed('shows the fix')]), twice([test('shows the fix')]), { ...R, tests: ['A › typo'] })
    expect(result.verdict).toBe('not-proven')
    expect(result.reasons[0]).toMatch(/^A › typo: no such test/)
  })
})
