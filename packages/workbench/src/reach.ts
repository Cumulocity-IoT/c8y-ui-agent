// Which changed test files an e2e run loads: the specs, the runner's config, the Cypress support files, and what they
// import, followed through relative imports. A changed test file outside that set (a script that starts the runner, a
// helper nothing imports) did not take part in the runs, so a proof says nothing about it.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, posix, relative, resolve } from 'node:path'

const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']
const INDEXES = ['index.ts', 'index.tsx', 'index.js', 'index.mjs']
const SOURCE = /\.[cm]?[jt]sx?$/
// import … from 'x', import 'x', export … from 'x', import('x'), require('x')
const SPECIFIERS = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"`]([^'"`\n]+)['"`]/g
// supportFile: 'cypress/support/e2e.ts' in a Cypress config, relative to the e2e root
const SUPPORT_FILE = /\bsupportFile\s*:\s*['"`]([^'"`\n]+)['"`]/g
const DEFAULT_CONFIGS = ['cypress.config.ts', 'cypress.config.mts', 'cypress.config.js', 'cypress.config.mjs', 'cypress.config.cjs', 'playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs']
const DEFAULT_SUPPORT = ['cypress/support/e2e', 'cypress/support/component']

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile()

function resolveFile(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier)
  for (const extension of EXTENSIONS) {
    if (isFile(`${base}${extension}`))
      return `${base}${extension}`
  }
  return INDEXES.map(index => join(base, index)).find(isFile)
}

function withExtension(path: string): string | undefined {
  return EXTENSIONS.map(extension => `${path}${extension}`).find(isFile)
}

/**
 * The files a run of `specs` loads in `repo`, relative to it: the specs, the runner's config (`configFile`, relative to
 * the e2e root; else the runners' default configs), the Cypress support files (the config's `supportFile`, else the
 * defaults), and every file they import through a relative path, transitively. Imports through path aliases or
 * packages are not followed.
 */
export function reachedFiles(repo: string, e2eRoot: string, specs: string[], configFile?: string): Set<string> {
  const root = resolve(repo, e2eRoot)
  const configs = configFile ? [resolve(root, configFile)] : DEFAULT_CONFIGS.map(name => join(root, name)).filter(isFile)
  const queue = [...specs.map(spec => resolve(repo, spec)), ...configs, ...DEFAULT_SUPPORT.map(path => withExtension(join(root, path))).filter((f): f is string => !!f)]
  const reached = new Set<string>()
  while (queue.length > 0) {
    const file = queue.shift()!
    if (reached.has(file) || !isFile(file))
      continue
    reached.add(file)
    if (!SOURCE.test(file))
      continue
    const text = readFileSync(file, 'utf8')
    for (const [, specifier] of text.matchAll(SPECIFIERS)) {
      if (specifier!.startsWith('.')) {
        const target = resolveFile(file, specifier!)
        if (target)
          queue.push(target)
      }
    }
    for (const [, support] of text.matchAll(SUPPORT_FILE)) {
      const target = withExtension(resolve(root, support!))
      if (target)
        queue.push(target)
    }
  }
  return new Set([...reached].map(file => relative(repo, file).split('\\').join(posix.sep)))
}

/** The changed test files (relative to the repository, not deleted) that a run of the specs does not load. */
export function unexercisedFiles(repo: string, e2eRoot: string, specs: string[], testFiles: string[], configFile?: string): string[] {
  const reached = reachedFiles(repo, e2eRoot, specs, configFile)
  return testFiles.filter(file => !reached.has(file))
}
