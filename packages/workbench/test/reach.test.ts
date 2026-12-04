import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { reachedFiles, unexercisedFiles } from '../src/reach'

let repo: string
const write = (file: string, content: string): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), content)
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'workbench-reach-'))
  write('test/config/app.config.ts', 'import { baseConfig } from \'./base.config\'\nexport default baseConfig()\n')
  write('test/config/base.config.ts', 'export const baseConfig = () => ({ e2e: { supportFile: \'cypress/support/index.ts\' } })\n')
  write('test/cypress/support/index.ts', 'import \'./commands\'\nconst { a } = require("./helpers/a")\n')
  write('test/cypress/support/commands.ts', 'export {}\n')
  write('test/cypress/support/helpers/a/index.ts', 'export const a = 1\n')
  write('test/cypress/support/unused.ts', 'export {}\n')
  write('test/cypress/e2e/a.cy.ts', 'import type { X } from \'../support/types\'\nimport { f } from \'../fixtures/f.json\'\nimport(\'../support/lazy\')\n')
  write('test/cypress/support/types.ts', 'export interface X {}\n')
  write('test/cypress/support/lazy.mts', 'export {}\n')
  write('test/cypress/fixtures/f.json', '{}\n')
  write('test/scripts/run.mts', 'import \'../cypress/support/commands\'\n')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe('reachedFiles', () => {
  it('follows the specs, the config, its support file, and their relative imports', () => {
    expect([...reachedFiles(repo, 'test', ['test/cypress/e2e/a.cy.ts'], 'config/app.config.ts')].sort()).toEqual([
      'test/config/app.config.ts',
      'test/config/base.config.ts',
      'test/cypress/e2e/a.cy.ts',
      'test/cypress/fixtures/f.json',
      'test/cypress/support/commands.ts',
      'test/cypress/support/helpers/a/index.ts',
      'test/cypress/support/index.ts',
      'test/cypress/support/lazy.mts',
      'test/cypress/support/types.ts',
    ])
  })

  it('takes the default config and support file without a configured config', () => {
    write('test/cypress.config.ts', 'export default {}\n')
    write('test/cypress/support/e2e.ts', 'import \'./unused\'\n')
    const reached = reachedFiles(repo, 'test', [])
    expect(reached).toContain('test/cypress.config.ts')
    expect(reached).toContain('test/cypress/support/unused.ts')
  })
})

describe('unexercisedFiles', () => {
  it('lists changed test files that no run loads, such as a script that starts the runner', () => {
    const changed = ['test/cypress/support/commands.ts', 'test/scripts/run.mts', 'test/cypress/support/unused.ts']
    expect(unexercisedFiles(repo, 'test', ['test/cypress/e2e/a.cy.ts'], changed, 'config/app.config.ts')).toEqual(['test/scripts/run.mts', 'test/cypress/support/unused.ts'])
  })
})
