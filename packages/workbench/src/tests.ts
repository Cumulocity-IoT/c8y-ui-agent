// One e2e run of an app in a checkout: the emulated tenant, the app's dev server (`ng serve`) and the test runner
// (Cypress or Playwright), through the Cumulocity UI SDK (runE2e), with every test's outcome as data (reporter/) and
// the emulator's gaps.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { e2eRunner, runE2e } from '@cumulocity-iot/ui-sdk'
import type { E2eRunner, GapRecord } from '@cumulocity-iot/ui-sdk'
import { run as runCommand } from './regression'
import { e2eConfigFile, worldFile } from './target'
import type { App, Target } from './target'
import { errorMessage, freePort, LogTail } from './util'

/** The same relative path from src/ (tests) and dist/ (the package). */
export const REPORTER = fileURLToPath(new URL('../reporter/index.cjs', import.meta.url))
export const PLAYWRIGHT_REPORTER = fileURLToPath(new URL('../reporter/playwright.cjs', import.meta.url))

export const RUNNER_NAMES: Record<E2eRunner, string> = { cypress: 'Cypress', playwright: 'Playwright' }

/**
 * How Angular dev servers report a failed build. `ng serve` keeps running after one, so the run would otherwise wait
 * for the app until the SDK's timeout (5 minutes).
 */
const BUILD_FAILED = /Failed to compile|Application bundle generation failed|✘ \[ERROR\]|^\s*ERROR in /

export interface TestResult {
  /** `<spec> › <suite> › … › <test>`, as the emulator's gap report names tests. */
  id: string
  /** Relative to the e2e root. */
  spec: string
  title: string[]
  state: 'passed' | 'failed' | 'pending' | 'skipped'
  /** Where it failed: its own body, or a hook (also its own beforeEach and afterEach; with Playwright, a fixture's setup). */
  failedIn?: 'test' | 'hook'
  /** The failed hook: `before each`, `before all`, `after each`, `after all`. */
  hook?: string
  error?: string
  /** More than 1 when it passed only on a retry. */
  attempts?: number
}

export interface TestRun {
  label: string
  runner: E2eRunner
  /** `completed`: the runner ran (see exitCode and tests). `build-failed`: the app did not build. `error`: anything else. */
  outcome: 'completed' | 'build-failed' | 'error'
  exitCode?: number
  tests: TestResult[]
  /** The requests the emulator could not answer as a tenant would (`expected: false` are its shortcomings). */
  gaps: GapRecord[]
  error?: string
  /** The last lines of the dev server's and the runner's output, when the run did not pass. */
  log?: string[]
}

/**
 * A completed run's failures that no failed test explains: a spec that did not load or a run that ended early. Cypress'
 * exit code counts failures, a spec that does not load as one; Playwright's is 1 for any failure.
 */
export function unexplainedFailures(run: TestRun): { count: number, message?: string } {
  const failed = run.tests.filter(test => test.state === 'failed').length
  const code = run.exitCode ?? 0
  if (run.runner === 'playwright') {
    return code !== 0 && failed === 0
      ? { count: 1, message: `Playwright exited with code ${code} without a failed test: a spec did not load or the run ended early (see log)` }
      : { count: 0 }
  }
  const count = code - failed
  return count > 0 ? { count, message: `Cypress counted ${count} failure(s) without a failed test: a spec did not load or ended early (see log)` } : { count: 0 }
}

export interface RunTestsOptions {
  target: Target
  app: App
  /** The checkout to run in: the repository, or a worktree of it. */
  checkout: string
  /** Spec files, relative to the checkout. */
  specs: string[]
  label: string
  signal?: AbortSignal
}

export function testId(spec: string, title: string[]): string {
  return [spec, ...title].join(' › ')
}

/** The reporter's lines; a run that ended early leaves fewer, or none. */
export function readResults(file: string): TestResult[] {
  if (!existsSync(file))
    return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    const raw = JSON.parse(line) as Omit<TestResult, 'id'>
    return { id: testId(raw.spec, raw.title), ...raw }
  })
}

function substitute(env: Record<string, string> | undefined, values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env ?? {}).map(([key, value]) => [key, value.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match)]))
}

/**
 * The runner of an app's e2e run: configured, else the one its config file names (`playwright.mock.config.ts`), else the
 * one the e2e root is set up for (the SDK's rule: Playwright with a playwright.config.* and no cypress.config.*).
 */
export function testRunner(target: Target, e2eRoot: string, configFile: string | undefined): E2eRunner {
  if (target.e2eRunner)
    return target.e2eRunner
  const named = configFile && basename(configFile).split('.')
  if (named?.includes('playwright') && !named.includes('cypress'))
    return 'playwright'
  if (named?.includes('cypress') && !named.includes('playwright'))
    return 'cypress'
  return e2eRunner(e2eRoot)
}

/**
 * runE2e passes one spec argument. Cypress takes a comma-separated list, relative to the e2e root; Playwright a regular
 * expression on the test file's absolute path, which `/…/` keeps from being read as a substring with flags. It names
 * the files below the e2e root, as given and as its real path (Playwright reports real paths).
 */
export function specArgument(runner: E2eRunner, specs: string[], e2eRoot: string): string | undefined {
  if (specs.length === 0)
    return undefined
  if (runner === 'cypress')
    return specs.join(',')
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  let real = e2eRoot
  try {
    real = realpathSync(e2eRoot)
  }
  catch {}
  const roots = [...new Set([e2eRoot, real])].map(root => escape(root.replace(/\/$/, '')))
  return `/^(?:${roots.join('|')})\\/(?:${specs.map(escape).join('|')})$/`
}

/**
 * What the runner needs besides its package, installed by the repository's own runner so the versions match, once per
 * e2e root and workbench process. Playwright installs no browser with the package: its Chromium. Cypress downloads its
 * binary in an install script, which pnpm skips unless the repository allows it (`allowBuilds`,
 * `onlyBuiltDependencies`): `cypress install` is a check when the binary is in Cypress' cache, a download otherwise.
 * `pnpm exec`, as runE2e starts the runner: a repository that pins npm fails both (docs/workflow.md, Not yet).
 */
const RUNNER_INSTALL: Record<E2eRunner, string[]> = {
  cypress: ['exec', 'cypress', 'install'],
  playwright: ['exec', 'playwright', 'install', 'chromium'],
}
const installs = new Map<string, Promise<void>>()
export function ensureRunner(runner: E2eRunner, e2eRoot: string, log: (line: string) => void, signal?: AbortSignal, command = 'pnpm'): Promise<void> {
  const key = `${runner}\0${e2eRoot}`
  let installed = installs.get(key)
  if (!installed) {
    installed = runCommand(command, RUNNER_INSTALL[runner], e2eRoot, log, signal).then(() => {})
    installed.catch(() => installs.delete(key))
    installs.set(key, installed)
  }
  return installed
}

const PLAYWRIGHT_CONFIGS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(ext => `playwright.config.${ext}`)

/**
 * The config file runE2e passes on. `pnpm exec` runs the runner in the nearest directory with a package.json, which
 * is not the e2e root when the root has none: Playwright would then find no config. Its config therefore goes as an
 * absolute path, the root's default one too; Cypress' as given, relative to the e2e root.
 */
export function runnerConfigFile(runner: E2eRunner, e2eRoot: string, configFile: string | undefined): string | undefined {
  if (runner !== 'playwright')
    return configFile
  const file = configFile ?? PLAYWRIGHT_CONFIGS.find(name => existsSync(join(e2eRoot, name)))
  return file && resolve(e2eRoot, file)
}

export async function runTests(options: RunTestsOptions): Promise<TestRun> {
  const { target, app, checkout, label } = options
  const e2eRoot = resolve(checkout, target.e2eRoot ?? '.')
  const configFile = e2eConfigFile(target, app)
  const runner = testRunner(target, e2eRoot, configFile)
  const name = RUNNER_NAMES[runner]
  const dir = await mkdtemp(join(tmpdir(), 'c8y-ui-workbench-'))
  const results = join(dir, 'results.jsonl')
  const log = new LogTail(400)
  const port = await freePort()
  const devPort = await freePort()
  const urls = { devUrl: `http://localhost:${devPort}`, mockUrl: `http://127.0.0.1:${port}` }

  // Until the app is served, a build error ends the run.
  const build = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, build.signal]) : build.signal
  let served = false
  let buildError: string | undefined
  const output = (line: string): void => {
    log.push(line)
    if (!served && !buildError && BUILD_FAILED.test(line)) {
      buildError = line.trim()
      build.abort(new Error('build failed'))
    }
  }
  // Ends when the app is served or the run is over: `ended`, not `served`, which a pending request would overwrite.
  let ended = false
  const watchServed = (async () => {
    while (!served && !ended && !signal.aborted) {
      const ok = await fetch(`${urls.devUrl}/apps/${app.config.contextPath}/cumulocity.json`, { signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false)
      served ||= ok
      if (!served && !ended)
        await new Promise(r => setTimeout(r, 1000))
    }
  })()

  try {
    // The world first: a run without one ends before an install.
    const world = worldFile(target)
    await ensureRunner(runner, e2eRoot, log.push, signal)
    const result = await runE2e({
      root: e2eRoot,
      runner,
      project: app.project,
      configFile: runnerConfigFile(runner, e2eRoot, configFile),
      contextPath: app.config.contextPath,
      config: app.config,
      world,
      auth: target.e2eAuth ?? 'open',
      port,
      devPort,
      spec: specArgument(runner, options.specs.map(spec => relative(e2eRoot, resolve(checkout, spec))), e2eRoot),
      env: {
        ...substitute(target.e2eEnv, urls),
        ...(runner === 'playwright' ? { PW_TEST_REPORTER: PLAYWRIGHT_REPORTER, C8Y_WORKBENCH_E2E_ROOT: e2eRoot } : { CYPRESS_REPORTER: REPORTER }),
        C8Y_WORKBENCH_RESULTS: results,
      },
      output,
      log: log.push,
      signal,
    })
    const tests = readResults(results)
    if (tests.length === 0)
      return { label, runner, outcome: 'error', exitCode: result.exitCode, tests, gaps: result.gaps, error: `${name} reported no tests: check the spec paths and the ${name} config`, log: log.tail(80) }
    return { label, runner, outcome: 'completed', exitCode: result.exitCode, tests, gaps: result.gaps, ...(result.exitCode === 0 ? {} : { log: log.tail(80) }) }
  }
  catch (error) {
    options.signal?.throwIfAborted()
    return { label, runner, outcome: buildError ? 'build-failed' : 'error', tests: [], gaps: [], error: buildError ?? errorMessage(error), log: log.tail(80) }
  }
  finally {
    ended = true
    await watchServed
    await rm(dir, { recursive: true, force: true })
  }
}
