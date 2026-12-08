import { describe, expect, it } from 'vitest'
import { E2E_FAILED_LABEL, E2E_NOT_RUN_LABEL, e2eReport, needsE2e, withoutE2e } from '../src/e2e'
import { LIMITS } from '../src/result'
import type { E2eRun } from '../src/result'

const HEAD = '7590210aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const NOT_CI = '> Runs on the agent\'s own runner, as the agent reports them. Not CI: see the pull request\'s checks.'

const passed: E2eRun = { app: 'kpi-widget', status: 'passed', detail: '12 of 12 tests in 2 runs (`check`)' }
const failed: E2eRun = { app: 'layered-map-widget', status: 'failed', detail: '3 of 24 tests failed in 1 of 2 runs' }
const notRun: E2eRun = { app: 'navigation-and-search', status: 'not-run', detail: '`check` could not serve the app' }

describe('e2eReport', () => {
  it('shows one app that passed as a note, without a label', () => {
    expect(e2eReport([passed], { head: HEAD })).toEqual({
      state: 'passed',
      text: [
        '> [!NOTE]',
        '> ✅ **E2E tests on the agent\'s runner: passed** · commit `7590210`',
        '>',
        '> | App | E2E tests | Detail |',
        '> |---|---|---|',
        '> | `kpi-widget` | ✅ Passed | 12 of 12 tests in 2 runs (`check`) |',
        '>',
        NOT_CI,
      ].join('\n'),
    })
  })

  it('takes the worst status for the block, lists the worst first, and counts the apps', () => {
    const report = e2eReport([passed, notRun, failed], { head: HEAD })
    expect(report).toMatchObject({ state: 'failed', label: E2E_FAILED_LABEL })
    expect(report?.text.split('\n')).toEqual([
      '> [!CAUTION]',
      '> ❌ **E2E tests on the agent\'s runner: failed** (1 failed, 1 not run, 1 passed) · commit `7590210`',
      '>',
      '> | App | E2E tests | Detail |',
      '> |---|---|---|',
      '> | `layered-map-widget` | ❌ Failed | 3 of 24 tests failed in 1 of 2 runs |',
      '> | `navigation-and-search` | ⚠️ Not run | `check` could not serve the app |',
      '> | `kpi-widget` | ✅ Passed | 12 of 12 tests in 2 runs (`check`) |',
      '>',
      NOT_CI,
    ])
  })

  it('warns when an app did not run and none failed', () => {
    const report = e2eReport([passed, notRun])
    expect(report).toMatchObject({ state: 'not-run', label: E2E_NOT_RUN_LABEL })
    expect(report?.text).toMatch(/^> \[!WARNING\]\n> ⚠️ \*\*E2E tests on the agent's runner: not run\*\* \(1 not run, 1 passed\)\n/)
  })

  it('says "not reported" for a result without runs, only where the playbook needs runtime evidence', () => {
    expect(e2eReport(undefined)).toBeUndefined()
    expect(e2eReport([], { required: false })).toBeUndefined()
    expect(e2eReport(undefined, { required: true, head: HEAD })).toEqual({
      state: 'not-reported',
      label: E2E_NOT_RUN_LABEL,
      text: [
        '> [!WARNING]',
        '> ⚠️ **E2E tests on the agent\'s runner: not reported** · commit `7590210`',
        '>',
        '> The agent\'s result names no e2e run. Treat the change as not run.',
        '>',
        NOT_CI,
      ].join('\n'),
    })
  })

  it('drops a block the agent copied to the start of its text, and nothing else', () => {
    const old = e2eReport([failed, passed], { head: HEAD })!.text
    expect(withoutE2e(`${old}\n\n> Draft: the scans fail.\n\n## Cause`)).toBe('> Draft: the scans fail.\n\n## Cause')
    expect(withoutE2e(`\n${old.replaceAll('\n', '\r\n')}\r\n\r\nBody`)).toBe('Body')
    expect(withoutE2e(old)).toBe('')
    // A quote of its own, and a block further down, are the agent's text.
    const own = `> Draft: the scans fail.\n\n${old}\n\n## Cause`
    expect(withoutE2e(own)).toBe(own)
    expect(withoutE2e('Body')).toBe('Body')
  })

  it('needs runs for every evidence level above static', () => {
    expect([undefined, 'static', 'observed', 'regression'].map(level => needsE2e(level as Parameters<typeof needsE2e>[0]))).toEqual([false, false, true, true])
  })

  it('fits before the longest pull request body and summary GitHub takes', () => {
    const runs = Array.from({ length: LIMITS.e2e }, (_, index): E2eRun => ({ app: `${index}`.padEnd(LIMITS.e2eApp, 'a'), status: ORDER[index % 3]!, detail: 'd'.repeat(LIMITS.e2eDetail) }))
    // GitHub's limit for a body, less the agent's text, the marker, the link, and the run footer of the status comment.
    expect(e2eReport(runs, { head: HEAD })!.text.length).toBeLessThanOrEqual(65_536 - LIMITS.text - 500)
  })
})

const ORDER = ['failed', 'not-run', 'passed'] as const
