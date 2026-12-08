// The e2e block: the agent's own e2e runs as the first lines of the pull request body and of the status comment,
// always in the same place and form, so that a failed or missing run is not lost in the agent's text (D24). The apply
// job writes it from result.json's `e2e`; the agent writes no such block itself. See docs/result.md.
import type { Evidence } from './playbook'
import type { E2eRun, E2eStatus } from './result'

/** The worst status of the apps: `failed`, then `not-run`, then `passed`. `not-reported`: the result names no app. */
export type E2eState = E2eStatus | 'not-reported'

/** The pull request's label while its e2e tests failed on the agent's runner, or did not run there. */
export const E2E_FAILED_LABEL = 'agent:e2e-failed'
export const E2E_NOT_RUN_LABEL = 'agent:e2e-not-run'
export const E2E_LABELS = [E2E_FAILED_LABEL, E2E_NOT_RUN_LABEL]

export interface E2eReport {
  state: E2eState
  /** The block, Markdown: a GitHub alert with one table row per app. */
  text: string
  /** The pull request's label; none when every app passed. */
  label?: string
}

/** The alert's kind, and how a status reads in the heading and in an app's row. */
const SHOWN: Record<E2eState, { alert: string, icon: string, heading: string, cell: string }> = {
  'failed': { alert: 'CAUTION', icon: '❌', heading: 'failed', cell: 'Failed' },
  'not-run': { alert: 'WARNING', icon: '⚠️', heading: 'not run', cell: 'Not run' },
  'not-reported': { alert: 'WARNING', icon: '⚠️', heading: 'not reported', cell: 'Not reported' },
  'passed': { alert: 'NOTE', icon: '✅', heading: 'passed', cell: 'Passed' },
}

/** Worst first: the order of the rows, and the state of the whole block. */
const ORDER: E2eStatus[] = ['failed', 'not-run', 'passed']

const NOT_CI = 'Runs on the agent\'s own runner, as the agent reports them. Not CI: see the pull request\'s checks.'

/** The heading of every block: how a copy of one is recognized in the agent's text. */
const HEADING = /^>.*\*\*E2E tests on the agent's runner: /

/**
 * The agent's text without an e2e block at its start. In a rework round the agent reads the pull request's body, which
 * starts with the last run's block, and may copy it into the new body: only this run's block is shown.
 */
export function withoutE2e(text: string): string {
  const lines = text.trimStart().split(/\r?\n/)
  const end = lines.findIndex(line => !line.startsWith('>'))
  const quote = lines.slice(0, end === -1 ? lines.length : end)
  return quote.some(line => HEADING.test(line)) ? lines.slice(quote.length).join('\n').trimStart() : text
}

/** A playbook whose evidence is a run on the emulator: its pull request names its e2e runs, or the block says it does not. */
export const needsE2e = (evidence: Evidence | undefined): boolean => evidence === 'observed' || evidence === 'regression'

/**
 * The block for a pull request result. `required`: the playbook needs runtime evidence, so a result without `e2e` gets
 * the block too, as "not reported"; otherwise such a result gets none. `head` is the commit the runs are about, from
 * the bundle.
 */
export function e2eReport(runs: E2eRun[] | undefined, options: { required?: boolean, head?: string } = {}): E2eReport | undefined {
  const apps = runs ?? []
  if (apps.length === 0 && !options.required)
    return undefined
  const state: E2eState = ORDER.find(status => apps.some(run => run.status === status)) ?? 'not-reported'
  const shown = SHOWN[state]
  // With several apps, how many ended how: the heading alone names only the worst.
  const counts = apps.length > 1
    ? ` (${ORDER.map(status => [apps.filter(run => run.status === status).length, SHOWN[status].heading] as const).filter(([count]) => count > 0).map(([count, heading]) => `${count} ${heading}`).join(', ')})`
    : ''
  const commit = options.head ? ` · commit \`${options.head.slice(0, 7)}\`` : ''
  const rows = [...apps]
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status))
    .map(run => `| \`${run.app}\` | ${SHOWN[run.status].icon} ${SHOWN[run.status].cell} | ${run.detail.trim()} |`)
  const lines = [
    `[!${shown.alert}]`,
    `${shown.icon} **E2E tests on the agent's runner: ${shown.heading}**${counts}${commit}`,
    '',
    ...rows.length > 0
      ? ['| App | E2E tests | Detail |', '|---|---|---|', ...rows]
      : ['The agent\'s result names no e2e run. Treat the change as not run.'],
    '',
    NOT_CI,
  ]
  return {
    state,
    text: lines.map(line => line ? `> ${line}` : '>').join('\n'),
    ...(state === 'failed' ? { label: E2E_FAILED_LABEL } : state === 'passed' ? {} : { label: E2E_NOT_RUN_LABEL }),
  }
}
