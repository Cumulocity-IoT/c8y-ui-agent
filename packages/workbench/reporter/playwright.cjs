// A Playwright reporter: writes the outcome of every test to the file in C8Y_WORKBENCH_RESULTS, one JSON line per
// test, in the format of the Cypress reporter (index.cjs). runTests sets it with PW_TEST_REPORTER, which Playwright adds
// to the reporters of the repository's config (D20). CommonJS without dependencies: Playwright loads it in its own Node.
//
// Written in onEnd, from each test's last attempt: Playwright retries tests that passed or were skipped too (a serial
// group after a failure, the tests a failed beforeAll skipped), so no attempt before the end is known to be the last.
// Tests that did not run (a stopped run) have no attempt.
'use strict'
const { appendFileSync, realpathSync } = require('node:fs')
const { relative } = require('node:path')

const ANSI = /\u001B\[[0-9;]*[A-Za-z]/g
const HOOKS = [[/beforeAll/i, 'before all'], [/beforeEach/i, 'before each'], [/afterAll/i, 'after all'], [/afterEach/i, 'after each']]

const message = error => String((error && (error.message || error.value)) || '').replace(ANSI, '').slice(0, 2000)

/** The describe titles and the test's own: no root, project or file suite, as Cypress' title path. */
function titlePath(test) {
  const titles = [test.title]
  for (let suite = test.parent; suite && suite.type === 'describe'; suite = suite.parent)
    titles.unshift(suite.title)
  return titles
}

/**
 * The hook or fixture a failure came from: the first failed step of the Before Hooks, or of the After Hooks when its
 * error is the attempt's first one. A test body that failed before a failing afterEach or fixture teardown failed in
 * the test.
 */
function failedHook(result) {
  for (const step of result.steps || []) {
    if (step.category !== 'hook' || !step.error)
      continue
    const after = /after/i.test(step.title)
    if (after && message(step.error) !== message(result.error))
      return undefined
    const failed = (step.steps || []).find(child => child.error)
    const name = failed && HOOKS.find(([pattern]) => pattern.test(failed.title))
    if (name)
      return name[1]
    // A fixture's setup or teardown: no hook of the spec, but not the test's body either.
    return failed && failed.category === 'fixture' ? `${after ? 'after' : 'before'} each (${failed.title})` : after ? 'after each' : 'before each'
  }
  return undefined
}

/** Real paths: Playwright reports them, and the e2e root may be a symbolic link (the temp directory on macOS). */
function real(path) {
  try {
    return realpathSync(path)
  }
  catch {
    return path
  }
}

class WorkbenchReporter {
  constructor() {
    this.file = process.env.C8Y_WORKBENCH_RESULTS
  }

  printsToStdio() {
    return false
  }

  onBegin(config, suite) {
    this.suite = suite
  }

  onEnd() {
    for (const test of this.suite ? this.suite.allTests() : [])
      this.write(test, test.results[test.results.length - 1])
  }

  write(test, result) {
    // Relative to the e2e root, as Cypress names specs; Playwright may run elsewhere (pnpm exec: the package's directory).
    const root = real(process.env.C8Y_WORKBENCH_E2E_ROOT || process.cwd())
    const line = { spec: relative(root, real(test.location.file)).split('\\').join('/'), title: titlePath(test) }
    const outcome = test.outcome()
    const declared = test.annotations.some(a => a.type === 'skip' || a.type === 'fixme')
    if (!result || result.status === 'interrupted')
      line.state = declared ? 'pending' : 'skipped'
    else if (result.status === 'skipped')
      line.state = declared ? 'pending' : 'skipped'
    else if (outcome === 'expected' || outcome === 'flaky') {
      line.state = 'passed'
      // Flaky: an earlier attempt failed. A test that passed in every attempt of a retried serial group is not.
      if (outcome === 'flaky')
        line.attempts = test.results.length
    }
    else {
      line.state = 'failed'
      const hook = failedHook(result)
      Object.assign(line, hook ? { failedIn: 'hook', hook } : { failedIn: 'test' }, { error: message(result.error) })
    }
    if (this.file)
      appendFileSync(this.file, `${JSON.stringify(line)}\n`)
  }
}

module.exports = WorkbenchReporter
