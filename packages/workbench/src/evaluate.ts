// The rules of prove_regression, as pure functions of the runs: which tests prove the change, and what limits the
// evidence. evaluate() for a product change, evaluateRepair() for a change to the tests only. See docs/prove-regression.md.
import type { GapRecord } from '@cumulocity-iot/ui-sdk'
import { unexplainedFailures } from './tests'
import type { TestResult, TestRun } from './tests'

/**
 * - `regression`: the tests fail on the base commit in their own body and pass twice on the change, without emulator
 *   gaps that could explain either.
 * - `repair`: no product file changed; the base's own tests fail, and the change's pass twice without losing a test of the
 *   base, without emulator gaps that could explain either.
 * - `observed`: the same outcomes, but an emulator gap may explain them: the change is observed, not proven.
 * - `not-proven`: the tests do not show the change (they pass on the base, fail only in a hook, or fail or are flaky
 *   on the change; for a repair, the base passes or the change loses a test).
 * - `inconclusive`: a run did not complete (build failure, setup error, no results).
 */
export type Verdict = 'regression' | 'repair' | 'observed' | 'not-proven' | 'inconclusive'

export interface TestVerdict {
  id: string
  spec: string
  base: string
  change: string[]
  proves: boolean
  /** Why it does not prove the change. */
  reason?: string
}

export interface Evaluation {
  verdict: Verdict
  reasons: string[]
  /** The tests that prove the change. */
  proving: string[]
  tests: TestVerdict[]
  /** Unexpected gaps of all runs, with the tests that sent them when the gap report names them. */
  gaps: GapRecord[]
  /** A repair: how the base's own tests failed, which the change repairs. */
  baseFailures?: string[]
}

const outcome = (test: TestResult | undefined): string => {
  if (!test)
    return 'missing'
  if (test.state === 'failed')
    return test.failedIn === 'hook' ? `failed in ${test.hook ?? 'a'} hook` : 'failed'
  return test.attempts && test.attempts > 1 ? `${test.state} on attempt ${test.attempts}` : test.state
}

const unexpected = (run: TestRun): GapRecord[] => run.gaps.filter(gap => !gap.expected)

const find = (run: TestRun, id: string): TestResult | undefined => run.tests.find(t => t.id === id)

/**
 * The rules every change run must meet, for a regression and a repair alike: each spec reports tests, the runner's exit
 * code is explained by failed tests, and every test passes in every change run on the first attempt. `ids`: the tests of
 * the change runs.
 */
function checkChanges(changes: TestRun[], specs: string[]): { reasons: string[], ids: string[] } {
  const reasons: string[] = []
  // A spec that does not load (a missing import) reports no tests, and the runner's exit code counts it as a failure.
  for (const run of changes) {
    for (const spec of specs) {
      if (!run.tests.some(t => t.spec === spec))
        reasons.push(`${spec}: no test results in ${run.label} (the spec did not load, or has no tests)`)
    }
    const { message } = unexplainedFailures(run)
    if (message)
      reasons.push(`${run.label}: ${message}`)
  }
  const ids = [...new Set(changes.flatMap(run => run.tests.map(t => t.id)))]
  // Every test of the change must pass in every change run: a failure elsewhere means the change broke something.
  for (const id of ids) {
    const results = changes.map(run => find(run, id))
    const failing = results.filter(t => t?.state === 'failed')
    const retried = results.filter(t => t?.state === 'passed' && (t.attempts ?? 1) > 1)
    if (failing.length === changes.length)
      reasons.push(`${id}: fails on the change`)
    else if (failing.length > 0 || retried.length > 0)
      reasons.push(`${id}: flaky on the change (${results.map(outcome).join(', ')})`)
  }
  return { reasons, ids }
}

export interface EvaluateOptions {
  /** The specs that ran, relative to the e2e root: each must report tests in every change run. */
  specs: string[]
  /** Tests that must prove the change (default: any test of the specs). */
  tests?: string[]
}

export function evaluate(base: TestRun, changes: TestRun[], options: EvaluateOptions): Evaluation {
  const named = options.tests && options.tests.length > 0 ? options.tests : undefined
  const reasons: string[] = []
  for (const run of [base, ...changes]) {
    if (run.outcome !== 'completed')
      reasons.push(`${run.label}: ${run.outcome === 'build-failed' ? 'the build failed' : 'the run failed'}: ${run.error ?? ''}`.trim())
  }
  if (reasons.length > 0)
    return { verdict: 'inconclusive', reasons, proving: [], tests: [], gaps: [] }

  const checked = checkChanges(changes, options.specs)
  reasons.push(...checked.reasons)
  const { ids } = checked

  // The tests of the change define what was run; the base may lack a test that the change adds to an existing spec.
  const missing = (named ?? []).filter(id => !ids.includes(id))
  for (const id of missing)
    reasons.push(`${id}: no such test in the change's runs (name tests as <spec> › <suite> › … › <test>, spec relative to the e2e root)`)
  const candidates = named ? named.filter(id => ids.includes(id)) : ids

  const tests: TestVerdict[] = []

  for (const id of candidates) {
    const onBase = find(base, id)
    const onChange = changes.map(run => find(run, id))
    const reference = onChange.find(Boolean) ?? onBase
    const verdict: TestVerdict = { id, spec: reference?.spec ?? '', base: outcome(onBase), change: onChange.map(outcome), proves: false }
    if (onChange.some(t => t?.state !== 'passed' || (t.attempts ?? 1) > 1))
      verdict.reason = 'does not pass on every change run'
    else if (!onBase)
      verdict.reason = 'not run on the base commit'
    else if (onBase.state === 'passed')
      verdict.reason = 'passes on the base commit: proves nothing'
    else if (onBase.state === 'failed' && onBase.failedIn === 'hook')
      verdict.reason = `fails in the ${onBase.hook ?? ''} hook on the base commit, not in its own body`
    else if (onBase.state !== 'failed')
      verdict.reason = `${onBase.state} on the base commit`
    else
      verdict.proves = true
    tests.push(verdict)
  }

  // Every unexpected gap counts. A proof runs only the tested specs, so their tests sent every request of the runs;
  // a test of a spec can set up state that its other tests depend on, and the requests outside tests (app start,
  // hooks) belong to the specs too. Filtering gaps by the names in the gap report would only hide gaps whose test
  // names differ from the reporter's, and turn `observed` into `regression`.
  const gaps = [base, ...changes].flatMap(unexpected)
  const proving = tests.filter(t => t.proves).map(t => t.id)
  if (named) {
    for (const t of tests.filter(t => !t.proves))
      reasons.push(`${t.id}: ${t.reason}`)
  }
  else if (proving.length === 0) {
    reasons.push('no test fails on the base commit in its own body and passes on the change')
  }
  if (reasons.length > 0)
    return { verdict: 'not-proven', reasons, proving: [], tests, gaps }

  if (gaps.length > 0) {
    return {
      verdict: 'observed',
      reasons: ['the emulator could not answer requests of the tested specs (see gaps): a gap may explain the outcome'],
      proving,
      tests,
      gaps,
    }
  }
  return { verdict: 'regression', reasons: [], proving, tests, gaps }
}

export interface RepairOptions extends EvaluateOptions {
  /** The specs of `specs` that exist on the base commit, relative to the e2e root: the base runs only those. */
  baseSpecs: string[]
}

const idle = (run: TestRun): number => run.tests.filter(t => t.state === 'pending' || t.state === 'skipped').length

/**
 * How the base's own tests fail: a run that ended without results, a spec that reported none, failures the runner
 * counted without a failed test, and failed tests, in their body or in a hook. A repair fixes a broken setup too, so,
 * unlike a regression, every kind counts. Empty: the base passes.
 */
export function baseFailures(base: TestRun, baseSpecs: string[]): string[] {
  if (base.outcome === 'error')
    return [`the run failed: ${base.error ?? 'no detail'}`]
  if (base.outcome !== 'completed')
    return []
  const failures: string[] = []
  for (const spec of baseSpecs) {
    if (!base.tests.some(t => t.spec === spec))
      failures.push(`${spec}: no test results (the spec did not load, or the run ended before it)`)
  }
  const { message } = unexplainedFailures(base)
  if (message)
    failures.push(message)
  for (const test of base.tests.filter(t => t.state === 'failed'))
    failures.push(`${test.id}: ${outcome(test)}`)
  return failures
}

/**
 * A change to the tests only: both sides run the same product code, so a test that fails on one side only proves
 * nothing about the product. What it can prove is a repair of the suite: the base's own tests fail, the change's pass
 * twice, and no test of the base is lost on the way. See docs/prove-regression.md.
 */
export function evaluateRepair(base: TestRun, changes: TestRun[], options: RepairOptions): Evaluation {
  const named = options.tests && options.tests.length > 0 ? options.tests : undefined
  const reasons: string[] = []
  // The base may fail to run (the runner crashed, a spec did not load): that is what a repair fixes. It must build,
  // and every change run must complete; otherwise there is nothing to compare.
  if (base.outcome === 'build-failed')
    reasons.push(`${base.label}: the build failed: ${base.error ?? ''}`.trim())
  for (const run of changes) {
    if (run.outcome !== 'completed')
      reasons.push(`${run.label}: ${run.outcome === 'build-failed' ? 'the build failed' : 'the run failed'}: ${run.error ?? ''}`.trim())
  }
  if (reasons.length > 0)
    return { verdict: 'inconclusive', reasons, proving: [], tests: [], gaps: [] }

  const checked = checkChanges(changes, options.specs)
  reasons.push(...checked.reasons)
  const { ids } = checked
  for (const id of (named ?? []).filter(id => !ids.includes(id)))
    reasons.push(`${id}: no such test in the change's runs (name tests as <spec> › <suite> › … › <test>, spec relative to the e2e root)`)

  const failures = baseFailures(base, options.baseSpecs)
  if (failures.length === 0)
    reasons.push('the base\'s own tests pass: nothing to repair')

  // No coverage lost: every test the base reported runs on the change, and one that ran on the base passes there.
  const tests: TestVerdict[] = []
  for (const onBase of base.tests) {
    const onChange = changes.map(run => find(run, onBase.id))
    const verdict: TestVerdict = { id: onBase.id, spec: onBase.spec, base: outcome(onBase), change: onChange.map(outcome), proves: false }
    const ran = onBase.state === 'passed' || onBase.state === 'failed'
    if (onChange.some(t => !t)) {
      verdict.reason = 'on the base, missing on the change: removed or renamed'
      reasons.push(`${onBase.id}: ${verdict.reason}`)
    }
    else if (ran && onChange.some(t => t!.state === 'pending' || t!.state === 'skipped')) {
      verdict.reason = `ran on the base, ${onChange.map(outcome).join(', ')} on the change: no longer runs`
      reasons.push(`${onBase.id}: ${verdict.reason}`)
    }
    else if (onChange.some(t => t!.state !== 'passed' || (t!.attempts ?? 1) > 1)) {
      verdict.reason = 'does not pass on every change run'
    }
    else if (onBase.state === 'failed') {
      verdict.proves = true
    }
    else {
      verdict.reason = `${onBase.state} on the base commit: repairs nothing`
    }
    tests.push(verdict)
  }
  for (const id of ids.filter(id => !find(base, id))) {
    const onChange = changes.map(run => find(run, id))
    tests.push({ id, spec: onChange.find(Boolean)?.spec ?? '', base: 'missing', change: onChange.map(outcome), proves: false, reason: 'not run on the base commit' })
  }
  for (const run of changes) {
    if (idle(run) > idle(base))
      reasons.push(`${run.label}: ${idle(run)} pending or skipped tests, the base ${idle(base)}`)
  }

  const gaps = [base, ...changes].flatMap(unexpected)
  const proving = tests.filter(t => t.proves).map(t => t.id)
  if (reasons.length > 0)
    return { verdict: 'not-proven', reasons, proving: [], tests, gaps, baseFailures: failures }
  if (gaps.length > 0) {
    return {
      verdict: 'observed',
      reasons: ['the emulator could not answer requests of the tested specs (see gaps): a gap may explain the outcome'],
      proving,
      tests,
      gaps,
      baseFailures: failures,
    }
  }
  return { verdict: 'repair', reasons: [], proving, tests, gaps, baseFailures: failures }
}
