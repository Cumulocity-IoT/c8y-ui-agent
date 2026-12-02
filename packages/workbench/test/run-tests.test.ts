import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runTests, testRunner } from '../src/tests'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
function repo(files: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-run-'))
  dirs.push(dir)
  for (const file of files)
    writeFileSync(join(dir, file), '')
  return dir
}

describe('runTests', () => {
  it('ends with an error when the run fails before the app is served', async () => {
    const dir = repo()
    const started = Date.now()
    const run = await runTests({
      target: { repo: dir, world: 'missing.json' },
      app: { name: 'app', dir: '', config: { version: '1024.21.3', contextPath: 'app' } },
      checkout: dir,
      specs: [],
      label: 'check',
    })
    expect(run).toMatchObject({ outcome: 'error', runner: 'cypress', error: expect.stringContaining('missing.json not found') })
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('testRunner', () => {
  it('takes the configured runner, then the config file\'s name, then the e2e root\'s config files', () => {
    const cypress = repo(['cypress.config.ts'])
    const playwright = repo(['playwright.config.ts'])
    const both = repo(['cypress.config.ts', 'playwright.config.ts'])
    expect(testRunner({ repo: both, world: '', e2eRunner: 'playwright' }, both, 'cypress.config.ts')).toBe('playwright')
    expect(testRunner({ repo: both, world: '' }, both, 'playwright.mock.config.ts')).toBe('playwright')
    expect(testRunner({ repo: both, world: '' }, both, 'config/{app}.config.ts')).toBe('cypress')
    expect(testRunner({ repo: playwright, world: '' }, playwright, undefined)).toBe('playwright')
    expect(testRunner({ repo: cypress, world: '' }, cypress, undefined)).toBe('cypress')
    expect(testRunner({ repo: playwright, world: '' }, playwright, 'cypress.kpi.config.ts')).toBe('cypress')
  })
})
