// A Playwright reporter: writes the outcome of every test to the file in C8Y_WORKBENCH_RESULTS, one JSON line per
// test, in the format of the Cypress reporter (index.cjs). runTests sets it with PW_TEST_REPORTER, which Playwright adds
// to the reporters of the repository's config (D20). CommonJS without dependencies: Playwright loads it in its own Node.
//
// Playwright calls onTestEnd once per attempt; a test's last attempt is the one it does not retry. Tests that did not
// run (a failed beforeAll in serial mode, a stopped run) get no call and are written in onEnd.
'use strict'
const { appendFileSync, realpathSync } = require('node:fs')
const { relative } = require('node:path')

const ANSI = /\u001B\[[0-9;]*[A-Za-z]/g
const HOOKS = [[/beforeAll/i, 'before all'], [/beforeEach/i, 'before each'], [/afterAll/i, 'after all'], [/afterEach/i, 'after each']]

/** The describe titles and the test's own: no root, project or file suite, as Cypress' title path. */
function titlePath(test) {
  const titles = [test.title]
  for (let suite = test.parent; suite && suite.type === 'describe'; suite = suite.parent)
    titles.unshift(suite.title)
  return titles
}

/** The hook or fixture an error came from: the first failed step of the Before Hooks or After Hooks of the attempt. */
function failedHook(result) {
  for (const step of result.steps || []) {
    if (step.category !== 'hook' || !step.error)
      continue
    const after = /after/i.test(step.title)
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

const message = error => String((error && (error.message || error.value)) || '').replace(ANSI, '').slice(0, 2000)

class WorkbenchReporter {
  constructor() {
    this.file = process.env.C8Y_WORKBENCH_RESULTS
    this.written = new Set()
  }

  printsToStdio() {
    return false
  }

  onBegin(config, suite) {
    this.suite = suite
  }

  onTestEnd(test, result) {
    const last = result.status === 'passed' || result.status === 'skipped' || result.status === 'interrupted' || result.retry >= test.retries || result.status === test.expectedStatus
    if (last)
      this.write(test, result)
  }

  onEnd() {
    for (const test of this.suite ? this.suite.allTests() : []) {
      if (!this.written.has(test))
        this.write(test, undefined)
    }
  }

  write(test, result) {
    this.written.add(test)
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
      if (test.results.length > 1)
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
