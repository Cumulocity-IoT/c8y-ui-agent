import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changedFiles, discard, isBuildOutput, isSpec, isTestFile, prepareCheckout, proveRegression } from '../src/regression'

let repo: string
let base: string
const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
const write = (file: string, content: string): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), content)
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'workbench-regression-'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  write('package.json', JSON.stringify({ name: 'app', dependencies: { '@c8y/ngx-components': '1024.21.3' } }))
  write('src/app.ts', 'export const a = 1\n')
  write('src/gone.ts', 'export const b = 1\n')
  write('test/cypress/e2e/a.cy.ts', 'it("a", () => {})\n')
  write('.gitignore', 'cypress.env.json\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  base = git('rev-parse', 'HEAD')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe('changedFiles', () => {
  it('finds committed, staged, unstaged, untracked and deleted files, and leaves out build output', async () => {
    write('src/app.ts', 'export const a = 2\n')
    git('commit', '-qam', 'change')
    write('test/cypress/e2e/a.cy.ts', 'it("a", () => { expect(2).to.eq(2) })\n')
    write('test/cypress/e2e/new.cy.ts', 'it("new", () => {})\n')
    unlinkSync(join(repo, 'src/gone.ts'))
    write('packages/x/dist/monaco-workers/w.js', '')
    write('cypress.env.json', '{}')
    const { changes, ignored } = await changedFiles(repo, base)
    expect(changes.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'src/app.ts', deleted: false },
      { path: 'src/gone.ts', deleted: true },
      { path: 'test/cypress/e2e/a.cy.ts', deleted: false },
      { path: 'test/cypress/e2e/new.cy.ts', deleted: false },
    ])
    expect(ignored).toEqual(['packages/x/dist/monaco-workers/w.js'])
  })
})

describe('prepareCheckout', () => {
  it('checks out the commit with the given files, without running hooks', async () => {
    write('.hooks/post-checkout', '#!/bin/sh\ntouch "$(git rev-parse --show-toplevel)/hook-ran"\n')
    chmodSync(join(repo, '.hooks/post-checkout'), 0o755)
    git('config', 'core.hooksPath', '.hooks')
    write('test/cypress/e2e/a.cy.ts', 'changed\n')
    unlinkSync(join(repo, 'src/gone.ts'))
    symlinkSync('a.cy.ts', join(repo, 'test/cypress/e2e/link.cy.ts'))
    const dir = join(mkdtempSync(join(tmpdir(), 'workbench-checkout-')), 'co')
    try {
      await prepareCheckout(repo, base, [
        { path: 'test/cypress/e2e/a.cy.ts', deleted: false },
        { path: 'src/gone.ts', deleted: true },
        { path: 'test/cypress/e2e/link.cy.ts', deleted: false },
      ], dir)
      expect(readFileSync(join(dir, 'test/cypress/e2e/a.cy.ts'), 'utf8')).toBe('changed\n')
      expect(existsSync(join(dir, 'src/gone.ts'))).toBe(false)
      expect(readlinkSync(join(dir, 'test/cypress/e2e/link.cy.ts'))).toBe('a.cy.ts')
      expect(readFileSync(join(dir, 'src/app.ts'), 'utf8')).toBe('export const a = 1\n')
      expect(existsSync(join(dir, 'hook-ran'))).toBe(false)
    }
    finally {
      git('worktree', 'remove', '--force', dir)
      rmSync(dirname(dir), { recursive: true, force: true })
    }
  })

  it('creates nothing once aborted', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'workbench-checkout-')), 'co')
    try {
      await expect(prepareCheckout(repo, base, [], dir, AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop')
      expect(existsSync(dir)).toBe(false)
      expect(git('worktree', 'list').split('\n')).toHaveLength(1)
    }
    finally {
      rmSync(dirname(dir), { recursive: true, force: true })
    }
  })
})

const proofDirs = (): string[] => readdirSync(tmpdir()).filter(name => name.startsWith('c8y-ui-workbench-proof-'))
async function gone(...paths: string[]): Promise<boolean> {
  for (let i = 0; i < 60 && paths.some(existsSync); i++)
    await new Promise(r => setTimeout(r, 200))
  return !paths.some(existsSync)
}

describe('discard', () => {
  it('deletes a proof directory that a step recreated after a first discard', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'c8y-ui-workbench-proof-'))
    mkdirSync(join(temp, 'base'))
    await discard(repo, temp)
    mkdirSync(join(temp, 'change', 'src'), { recursive: true })
    await discard(repo, temp)
    expect(await gone(temp, `${temp}-discarded`)).toBe(true)
  }, 20_000)
})

describe('proveRegression', () => {
  it('runs a repair proof without a product change, and lists the changed test files no run loads', async () => {
    write('test/cypress/e2e/a.cy.ts', 'it("a", () => { expect(1).to.eq(2) })\n')
    write('test/scripts/run.mts', 'export {}\n')
    const result = await proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base, specs: ['test/cypress/e2e/a.cy.ts'] })
    expect(result.proof).toBe('repair')
    expect(result.productFiles).toEqual([])
    expect(result.unexercised).toEqual(['test/scripts/run.mts'])
    // No lockfile in the fixture: the install fails on both sides, after the checkouts.
    expect(result.verdict).toBe('inconclusive')
    expect(result.reasons[0]).toContain('install failed')
    expect(git('worktree', 'list').split('\n')).toHaveLength(1)
  }, 20_000)

  it('does not run a repair proof of specs the base does not have', async () => {
    write('test/cypress/e2e/new.cy.ts', 'it("new", () => {})\n')
    const result = await proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base })
    expect(result).toMatchObject({ proof: 'repair', verdict: 'not-proven', runs: [] })
    expect(result.reasons[0]).toContain('none of the specs exists on the base commit')
    expect(git('worktree', 'list').split('\n')).toHaveLength(1)
  }, 20_000)

  it('runs a regression proof with a product change', async () => {
    write('src/app.ts', 'export const a = 2\n')
    write('test/cypress/e2e/a.cy.ts', 'changed\n')
    const result = await proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base })
    expect(result).toMatchObject({ proof: 'regression', productFiles: ['src/app.ts'], unexercised: [], verdict: 'inconclusive' })
  }, 20_000)

  it('discards the worktrees of proofs whose process is gone', async () => {
    const stale = mkdtempSync(join(tmpdir(), 'c8y-ui-workbench-proof-'))
    git('worktree', 'add', '--detach', join(stale, 'base'), base)
    writeFileSync(join(stale, 'pid'), '999999')
    const running = mkdtempSync(join(tmpdir(), 'c8y-ui-workbench-proof-'))
    git('worktree', 'add', '--detach', join(running, 'base'), base)
    writeFileSync(join(running, 'pid'), String(process.pid))
    try {
      write('test/cypress/e2e/a.cy.ts', 'changed\n')
      await proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base })
      const worktrees = git('worktree', 'list')
      expect(worktrees).not.toContain(stale.split('/').pop())
      expect(worktrees).toContain(running.split('/').pop())
      expect(existsSync(stale)).toBe(false)
    }
    finally {
      git('worktree', 'remove', '--force', join(running, 'base'))
      rmSync(running, { recursive: true, force: true })
    }
  }, 20_000)

  it('deletes discarded proof directories that were left behind', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'c8y-ui-workbench-proof-'))
    mkdirSync(join(temp, 'base'))
    const left = `${temp}-discarded`
    renameSync(temp, left)
    write('src/app.ts', 'export const a = 2\n')
    write('test/cypress/e2e/a.cy.ts', 'changed\n')
    await proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base })
    expect(await gone(left)).toBe(true)
  }, 20_000)

  it('creates no proof directory once aborted', async () => {
    write('src/app.ts', 'export const a = 2\n')
    write('test/cypress/e2e/a.cy.ts', 'changed\n')
    const before = proofDirs()
    await expect(proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base, signal: AbortSignal.abort(new Error('stop')) })).rejects.toThrow('stop')
    expect(proofDirs().filter(name => !before.includes(name))).toEqual([])
    expect(git('worktree', 'list').split('\n')).toHaveLength(1)
  })

  it('rejects specs and an e2e root outside the repository', async () => {
    write('src/app.ts', 'export const a = 2\n')
    await expect(proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base, specs: ['../x.cy.ts'] })).rejects.toThrow('outside the repository')
    await expect(proveRegression({ target: { repo, world: 'w.json', e2eRoot: '/tmp' }, app: basename(repo), base })).rejects.toThrow('outside the repository')
  })

  it('rejects an option as base', async () => {
    await expect(proveRegression({ target: { repo, world: 'w.json', e2eRoot: 'test' }, app: basename(repo), base: '--output=/tmp/x' })).rejects.toThrow()
  })
})

describe('test files', () => {
  it('are the files under the e2e root', () => {
    expect(isTestFile('test/cypress/e2e/a.cy.ts', 'test')).toBe(true)
    expect(isTestFile('test/config/a.config.ts', './test/')).toBe(true)
    expect(isTestFile('testing/a.ts', 'test')).toBe(false)
    expect(isTestFile('packages/a/src/a.ts', 'test')).toBe(false)
  })

  it('are Cypress folders, specs, configs and the configured config file with the e2e root at the repository root', () => {
    expect(isTestFile('cypress/support/e2e.ts')).toBe(true)
    expect(isTestFile('src/app.cy.ts', '.')).toBe(true)
    expect(isTestFile('cypress.config.ts')).toBe(true)
    expect(isTestFile('apps/x/cypress.config.mjs')).toBe(true)
    expect(isTestFile('cypress.env.json')).toBe(true)
    expect(isTestFile('e2e/kpi.config.ts', '.', 'e2e/{app}.config.ts')).toBe(true)
    expect(isTestFile('e2e/kpi.config.ts')).toBe(false)
    expect(isTestFile('src/app.ts')).toBe(false)
  })

  it('are Playwright folders and configs with the e2e root at the repository root, not unit tests', () => {
    expect(isTestFile('playwright/app.spec.ts')).toBe(true)
    expect(isTestFile('playwright/selectors.ts')).toBe(true)
    expect(isTestFile('playwright.config.ts')).toBe(true)
    expect(isTestFile('playwright.mock.config.mts')).toBe(true)
    expect(isTestFile('src/app/app.component.spec.ts')).toBe(false)
    expect(isTestFile('.playwright/cli.config.json')).toBe(false)
  })

  it('specs are the runner\'s spec files', () => {
    expect(isSpec('test/cypress/e2e/a.cy.ts')).toBe(true)
    expect(isSpec('test/cypress/e2e/a.cy.mjs')).toBe(true)
    expect(isSpec('test/config/a.config.ts')).toBe(false)
    expect(isSpec('e2e/tests/a.spec.ts')).toBe(false)
    expect(isSpec('e2e/tests/a.spec.ts', 'playwright')).toBe(true)
    expect(isSpec('e2e/tests/a.test.mjs', 'playwright')).toBe(true)
    expect(isSpec('e2e/tests/auth.setup.ts', 'playwright')).toBe(false)
    expect(isSpec('e2e/cypress/e2e/a.cy.ts', 'playwright')).toBe(false)
  })

  it('leave out build output and what e2e runs copy into the checkout', () => {
    for (const path of ['dist/a.js', 'packages/kpi/.angular/cache/x', 'test/review-screenshots/a.png', 'e2e/test-results/a/trace.zip',
      'e2e/test-results-widgets/x.png', 'playwright-report/index.html', 'test/cypress/screenshots/a.png', 'cypress/videos/a.mp4'])
      expect(isBuildOutput(path), path).toBe(true)
    for (const path of ['src/dist.ts', 'test/cypress/e2e/screenshots.cy.ts', 'docs/test-results.md', 'src/review-screenshots.ts'])
      expect(isBuildOutput(path), path).toBe(false)
  })
})
