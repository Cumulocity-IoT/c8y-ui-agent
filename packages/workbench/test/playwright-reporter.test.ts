// The Playwright reporter in a real Playwright run (the workbench's @playwright/test), added with PW_TEST_REPORTER as
// runTests adds it. The specs use no browser.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PLAYWRIGHT_REPORTER, readResults, specArgument } from '../src/tests'

const CLI = createRequire(import.meta.url).resolve('@playwright/test/cli')

const SPECS: Record<string, string> = {
  'tests/outcomes.spec.mjs': `
import { existsSync, writeFileSync } from 'node:fs'
import { test, expect } from '@playwright/test'
test.describe('outcomes', () => {
  test('passes', () => {})
  test('fails', () => { expect(1).toBe(2) })
  test.skip('is skipped', () => {})
  test('passes on a retry', () => {
    const marker = process.env.MARKER
    if (!existsSync(marker)) { writeFileSync(marker, ''); throw new Error('first attempt') }
  })
})
`,
  'tests/hooks.spec.mjs': `
import { test as base } from '@playwright/test'
base.describe('before each', () => {
  base.beforeEach(() => { throw new Error('hook boom') })
  base('is set up by a failing hook', () => {})
})
const test = base.extend({ broken: async ({}, use) => { throw new Error('fixture boom') } })
test('uses a broken fixture', ({ broken }) => {})
`,
  'tests/serial.spec.mjs': `
import { test } from '@playwright/test'
test.describe.serial('serial', () => {
  test.beforeAll(() => { throw new Error('before all boom') })
  test('first', () => {})
  test('second', () => {})
})
`,
}

let dir: string
let results: string

/** Playwright in the e2e root, or elsewhere with the e2e root in the environment, as runTests runs it. */
function playwright(args: string[] = [], root?: string): ReturnType<typeof spawnSync> {
  rmSync(results, { force: true })
  return spawnSync(process.execPath, [CLI, 'test', ...args, ...(root ? ['--config', join(root, 'playwright.config.mjs')] : [])], {
    cwd: root ? tmpdir() : dir,
    env: { ...process.env, PW_TEST_REPORTER: PLAYWRIGHT_REPORTER, C8Y_WORKBENCH_RESULTS: results, ...(root && { C8Y_WORKBENCH_E2E_ROOT: root }), MARKER: join(dir, 'marker'), CI: '1' },
    encoding: 'utf8',
  })
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'playwright-reporter-'))
  results = join(dir, 'results.jsonl')
  // The specs import @playwright/test from the workbench's dependencies.
  symlinkSync(join(import.meta.dirname, '..', 'node_modules'), join(dir, 'node_modules'))
  mkdirSync(join(dir, 'tests'))
  for (const [file, source] of Object.entries(SPECS))
    writeFileSync(join(dir, file), source)
  writeFileSync(join(dir, 'playwright.config.mjs'), `export default { testDir: './tests', workers: 1, retries: 1, reporter: 'list' }\n`)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('the Playwright reporter', () => {
  it('writes every test with its outcome, next to the config\'s reporter', () => {
    const run = playwright()
    expect(run.status).toBe(1)
    // The config's list reporter still prints.
    expect(run.stdout).toContain('outcomes')
    const byTitle = Object.fromEntries(readResults(results).map(test => [test.title.join(' / '), test]))
    expect(Object.keys(byTitle)).toHaveLength(8)
    expect(byTitle['outcomes / passes']).toMatchObject({ id: 'tests/outcomes.spec.mjs › outcomes › passes', spec: 'tests/outcomes.spec.mjs', state: 'passed' })
    expect(byTitle['outcomes / passes'].attempts).toBeUndefined()
    expect(byTitle['outcomes / fails']).toMatchObject({ state: 'failed', failedIn: 'test', error: expect.stringContaining('Expected: 2') })
    expect(byTitle['outcomes / is skipped']).toMatchObject({ state: 'pending' })
    expect(byTitle['outcomes / passes on a retry']).toMatchObject({ state: 'passed', attempts: 2 })
    expect(byTitle['before each / is set up by a failing hook']).toMatchObject({ state: 'failed', failedIn: 'hook', hook: 'before each', error: expect.stringContaining('hook boom') })
    expect(byTitle['uses a broken fixture']).toMatchObject({ state: 'failed', failedIn: 'hook', hook: expect.stringMatching(/^before each \(.*broken.*\)$/), error: expect.stringContaining('fixture boom') })
    expect(byTitle['serial / first']).toMatchObject({ state: 'failed', failedIn: 'hook', hook: 'before all' })
    expect(byTitle['serial / second']).toMatchObject({ state: 'skipped' })
  }, 60_000)

  it('runs only the specs of the spec argument', () => {
    const run = playwright([specArgument('playwright', ['tests/serial.spec.mjs', 'tests/hooks.spec.mjs'])!])
    expect(run.status).toBe(1)
    expect([...new Set(readResults(results).map(test => test.spec))].sort()).toEqual(['tests/hooks.spec.mjs', 'tests/serial.spec.mjs'])
    // A path is no substring: `s.spec.mjs` is not `hooks.spec.mjs`.
    expect(playwright([specArgument('playwright', ['s.spec.mjs'])!]).status).not.toBe(0)
    expect(readResults(results)).toEqual([])
  }, 60_000)

  it('names specs relative to the e2e root from another directory, also through a symbolic link', () => {
    const link = join(mkdtempSync(join(tmpdir(), 'playwright-link-')), 'e2e')
    symlinkSync(dir, link)
    try {
      playwright([specArgument('playwright', ['tests/serial.spec.mjs'])!], link)
      expect([...new Set(readResults(results).map(test => test.spec))]).toEqual(['tests/serial.spec.mjs'])
    }
    finally {
      rmSync(join(link, '..'), { recursive: true, force: true })
    }
  }, 60_000)
})

describe('specArgument', () => {
  it('lists Cypress specs, and anchors Playwright\'s on whole path segments', () => {
    expect(specArgument('cypress', ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts'])).toBe('cypress/e2e/a.cy.ts,cypress/e2e/b.cy.ts')
    expect(specArgument('playwright', [])).toBeUndefined()
    const pattern = specArgument('playwright', ['playwright/a.spec.ts'])!
    const re = new RegExp(pattern.slice(1, -1))
    expect(re.test('/repo/e2e/playwright/a.spec.ts')).toBe(true)
    expect(re.test('/repo/e2e/playwright/xa.spec.ts')).toBe(false)
    expect(re.test('/repo/e2e/playwright/a_spec.ts')).toBe(false)
  })
})
