// prove_regression: run the changed e2e tests on the base commit without the product change, then twice on the
// change, and decide whether they prove it (evaluate.ts). Without a product change, a repair proof: the base runs its
// own tests, and the change must repair them without losing one (evaluateRepair).
//
// Both sides are built the same way, outside the repository's checkout: two git worktrees of the base commit, one with
// the change's test files copied in (the base; for a repair, none), one with all changed files (the change), each with
// a fresh install.
// Files that git ignores (cypress.env.json, .env, build output) reach neither side, so they cannot make a test fail on
// one side only. The checkout itself is not modified.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, posix, relative, resolve } from 'node:path'
import { baseFailures, evaluate, evaluateRepair } from './evaluate'
import type { Evaluation } from './evaluate'
import { unexercisedFiles } from './reach'
import { e2eConfigFile, resolveApp, WorkbenchError } from './target'
import type { Target } from './target'
import { runTests, testRunner } from './tests'
import type { TestRun } from './tests'
import { LogTail } from './util'

export interface ProveRegressionOptions {
  target: Target
  app: string
  /** The commit without the product change (default: the merge base of HEAD and the remote's default branch). */
  base?: string
  /** Spec files, relative to the repository (default: the changed spec files among the test files). */
  specs?: string[]
  /** Tests that must prove the change, as `<spec> › <suite> › … › <test>` (default: any test of the specs). */
  tests?: string[]
  /** Run the base and the first change run at the same time (default true). */
  parallel?: boolean
  signal?: AbortSignal
  /** Progress messages. */
  log?: (line: string) => void
}

export interface RegressionResult extends Evaluation {
  app: string
  /** `regression` with a product change; `repair` when every changed file is a test file. */
  proof: 'regression' | 'repair'
  /** The base commit. */
  base: string
  /** The change: HEAD, plus uncommitted and untracked files. */
  head: string
  specs: string[]
  /** Files that differ from the base and count as tests: both sides get them. */
  testFiles: string[]
  /** Files that differ from the base outside the tests: the product change, which only the change side gets. */
  productFiles: string[]
  /** Untracked build and test output in the checkout (dist/, .angular/, test-results/, …): left out on both sides. */
  ignoredFiles: string[]
  /**
   * Changed test files that a run of the specs does not load (no spec, config, or support file imports them, such as a
   * script that starts the runner): the proof says nothing about them.
   */
  unexercised: string[]
  runs: TestRun[]
}

export interface Change {
  path: string
  deleted: boolean
}

export function run(command: string, args: string[], cwd: string, output?: (line: string) => void, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], signal })
    let stdout = ''
    const stderr = new LogTail(40)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => chunk.toString().split('\n').filter(Boolean).forEach((line) => {
      stderr.push(line)
      output?.(line)
    }))
    child.on('error', reject)
    child.on('close', code => code === 0
      ? resolve(stdout)
      : reject(new WorkbenchError(`${command} ${args.join(' ')} failed (${code}): ${stderr.tail(10).join('\n')}`)))
  })
}

// Hooks off: `worktree add` would run the repository's post-checkout hook (also from a tracked core.hooksPath).
const git = (repo: string, ...args: string[]): Promise<string> => run('git', ['-c', 'core.hooksPath=/dev/null', '-C', repo, ...args], repo)

async function defaultBase(repo: string): Promise<string> {
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master']) {
    try {
      return (await git(repo, 'merge-base', 'HEAD', ref)).trim()
    }
    catch {}
  }
  throw new WorkbenchError('no base given, and HEAD has no merge base with origin/HEAD, origin/main or origin/master')
}

/**
 * What dev servers and e2e runs write next to the sources; untracked files there are output, not part of the change:
 * build output, and the screenshots and reports the UI SDK's runE2e copies into the e2e root after a run.
 */
export const isBuildOutput = (path: string): boolean =>
  /(^|\/)(dist|\.angular|review-screenshots|test-results[^/]*|playwright-report[^/]*|cypress\/(screenshots|videos|downloads))\//.test(path)

/** Every file that differs between `base` and the working tree: committed, staged, unstaged and untracked. */
export async function changedFiles(repo: string, base: string): Promise<{ changes: Change[], ignored: string[] }> {
  const diff = (await git(repo, 'diff', '--name-status', '--no-renames', '-z', base, '--')).split('\0').filter(Boolean)
  const changes: Change[] = []
  for (let i = 0; i < diff.length; i += 2)
    changes.push({ path: diff[i + 1]!, deleted: diff[i] === 'D' })
  const untracked = (await git(repo, 'ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean)
  return {
    changes: [...changes, ...untracked.filter(path => !isBuildOutput(path)).map(path => ({ path, deleted: false }))],
    ignored: untracked.filter(isBuildOutput),
  }
}

/**
 * Whether a changed file belongs to the tests: everything under the e2e root; with the e2e root at the repository
 * root, Cypress and Playwright folders, Cypress specs, the runners' configs and cypress.env.json, and the configured
 * config file.
 */
export function isTestFile(path: string, e2eRoot = '.', e2eConfig?: string): boolean {
  const root = posix.normalize(e2eRoot.replaceAll('\\', '/')).replace(/\/$/, '')
  if (root !== '.' && root !== '')
    return path.startsWith(`${root}/`)
  if (e2eConfig) {
    const pattern = new RegExp(`^${posix.normalize(e2eConfig).replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\\{app\\\}|\{app\}/g, '[^/]+')}$`)
    if (pattern.test(path))
      return true
  }
  return /(^|\/)(cypress|playwright)\//.test(path) || /\.cy\.[cm]?[jt]sx?$/.test(path)
    || /(^|\/)cypress\.(config\.[cm]?[jt]s|env\.json)$/.test(path) || /(^|\/)playwright(\.[\w-]+)*\.config\.[cm]?[jt]s$/.test(path)
}

/** A spec file of the runner, as its default test match names them: `*.cy.*` for Cypress, `*.spec.*` and `*.test.*` for Playwright. */
export const isSpec = (path: string, runner: TestRun['runner'] = 'cypress'): boolean =>
  runner === 'playwright' ? /\.(spec|test)\.[cm]?[jt]sx?$/.test(path) : /\.cy\.[cm]?[jt]sx?$/.test(path)

/** A path given to a tool, relative to the repository, that must stay inside it. */
export function inside(repo: string, path: string, what: string): string {
  const rel = relative(repo, resolve(repo, path))
  if (rel.startsWith('..') || isAbsolute(rel))
    throw new WorkbenchError(`${what} ${path} is outside the repository`)
  return normalize(rel).replaceAll('\\', '/')
}

async function install(dir: string, log: (line: string) => void, signal?: AbortSignal): Promise<void> {
  if (existsSync(join(dir, 'pnpm-lock.yaml')))
    await run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], dir, log, signal)
  else if (existsSync(join(dir, 'package-lock.json')))
    await run('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund'], dir, log, signal)
  else if (existsSync(join(dir, 'package.json')))
    throw new WorkbenchError(`${dir}: no pnpm-lock.yaml or package-lock.json; other package managers are not supported yet`)
}

/**
 * A worktree of `commit` at `dir` with `files` taken from the repository's working tree (deleted ones removed). Stops
 * between files once aborted: a copy after a discard would recreate the directory.
 */
export async function prepareCheckout(repo: string, commit: string, files: Change[], dir: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  await git(repo, 'worktree', 'add', '--detach', dir, commit)
  for (const file of files) {
    signal?.throwIfAborted()
    const to = join(dir, file.path)
    // Recursive: a path can change between a file and a directory.
    await rm(to, { recursive: true, force: true })
    if (file.deleted)
      continue
    const from = join(repo, file.path)
    await mkdir(dirname(to), { recursive: true })
    const stat = await lstat(from)
    if (stat.isSymbolicLink())
      await symlink(await readlink(from), to)
    else if (stat.isDirectory())
      throw new WorkbenchError(`${file.path}: a submodule or directory entry; submodules are not supported`)
    else
      await copyFile(from, to)
  }
}

const PROOF_DIR = 'c8y-ui-workbench-proof-'
const DISCARDED = '-discarded'
// The temp directories of the proofs in progress in this process, for shutdown.
const active = new Map<string, string>()

/**
 * Remove a proof's temp directory and its worktrees fast enough for a client that kills the server seconds after
 * disconnecting: rename the directory (instant), let `git worktree prune` drop the registrations of the now missing
 * worktrees, and delete the files in a detached process that outlives this one. The delay lets dev servers that were
 * just told to stop leave the directory first.
 *
 * The delete covers both paths and starts before the prune: a step that was still writing can recreate `temp` after a
 * first discard (then the rename fails), and a process killed during the prune must not leave `trash` behind.
 */
export async function discard(repo: string, temp: string): Promise<void> {
  active.delete(temp)
  const trash = `${temp}${DISCARDED}`
  await rename(temp, trash).catch(() => {})
  deleteDetached([temp, trash], 5)
  await git(repo, 'worktree', 'prune').catch(() => {})
}

/** Delete `paths` after `delay` seconds in a detached process that outlives this one. */
function deleteDetached(paths: string[], delay: number): void {
  spawn('sh', ['-c', `sleep ${delay}; rm -rf "$@"`, 'sh', ...paths], { detached: true, stdio: 'ignore' }).unref()
}

/** Discard every proof in progress in this process: on shutdown, after aborting them. */
export async function discardActiveProofs(): Promise<void> {
  await Promise.all([...active].map(([temp, repo]) => discard(repo, temp)))
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Worktrees of proofs whose process is gone (killed before its cleanup), found through their pid file, and discarded
 * proof directories whose delete never started (killed between the rename and the delete), in any repository.
 */
async function discardStaleProofs(repo: string): Promise<void> {
  const discarded = (await readdir(tmpdir()).catch(() => [])).filter(name => name.startsWith(PROOF_DIR) && name.endsWith(DISCARDED))
  if (discarded.length > 0)
    deleteDetached(discarded.map(name => join(tmpdir(), name)), 0)
  const list = await git(repo, 'worktree', 'list', '--porcelain')
  const temps = new Set(list.split('\n').filter(line => line.startsWith('worktree ')).map(line => dirname(line.slice('worktree '.length)))
    .filter(temp => basename(temp).startsWith(PROOF_DIR)))
  for (const temp of temps) {
    let pid = 0
    try {
      pid = Number(readFileSync(join(temp, 'pid'), 'utf8'))
    }
    catch {}
    if (!pid || !alive(pid))
      await discard(repo, temp)
  }
}

async function installCheckout(checkout: string, target: Target, runner: TestRun['runner'], label: string, signal?: AbortSignal): Promise<TestRun | undefined> {
  const log = new LogTail(80)
  try {
    await install(checkout, log.push, signal)
    const e2eRoot = join(checkout, target.e2eRoot ?? '.')
    if (e2eRoot !== checkout && (existsSync(join(e2eRoot, 'pnpm-lock.yaml')) || existsSync(join(e2eRoot, 'package-lock.json'))))
      await install(e2eRoot, log.push, signal)
    return undefined
  }
  catch (error) {
    signal?.throwIfAborted()
    return { label, runner, outcome: 'error', tests: [], gaps: [], error: `install failed: ${(error as Error).message}`, log: log.tail() }
  }
}

/** Both settled, then the first rejection: cleanup must not remove a worktree that a run still uses. */
async function both<A, B>(a: Promise<A>, b: Promise<B>): Promise<[A, B]> {
  const [ra, rb] = await Promise.allSettled([a, b])
  if (ra.status === 'rejected')
    throw ra.reason
  if (rb.status === 'rejected')
    throw rb.reason
  return [ra.value, rb.value]
}

export async function proveRegression(options: ProveRegressionOptions): Promise<RegressionResult> {
  const { target, signal, log = () => {} } = options
  const repo = (await git(target.repo, 'rev-parse', '--show-toplevel')).trim()
  const e2eRoot = inside(repo, target.e2eRoot ?? '.', 'the e2e root')
  const scoped: Target = { ...target, repo, e2eRoot }
  const app = resolveApp(repo, options.app)
  const configFile = e2eConfigFile(scoped, app)
  const runner = testRunner(scoped, resolve(repo, e2eRoot), configFile)
  const baseRef = options.base ?? await defaultBase(repo)
  const base = (await git(repo, 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`)).trim()
  const head = (await git(repo, 'rev-parse', 'HEAD')).trim()
  // Worktrees of proofs that were killed: their directories are gone, or their process is.
  await git(repo, 'worktree', 'prune').catch(() => {})
  await discardStaleProofs(repo).catch(() => {})

  const { changes, ignored } = await changedFiles(repo, base)
  const testFiles = changes.filter(c => isTestFile(c.path, e2eRoot, target.e2eConfig && posix.join(e2eRoot, target.e2eConfig)))
  const productFiles = changes.filter(c => !testFiles.includes(c)).map(c => c.path)
  const specs = options.specs?.map(spec => inside(repo, spec, 'spec')) ?? testFiles.filter(c => !c.deleted && isSpec(c.path, runner)).map(c => c.path)
  if (specs.length === 0)
    throw new WorkbenchError(`no spec files changed since ${base.slice(0, 12)} under ${e2eRoot === '.' ? 'the repository' : e2eRoot}; name them with specs`)
  const dirty = changes.length > 0 && (await git(repo, 'status', '--porcelain')).trim() !== ''
  // Without a product change, both sides would run the same code: a failure on one side only is chance, not proof of a
  // product fix. What such a change can show is a repair of the suite: the base runs its own tests instead.
  const proof: RegressionResult['proof'] = productFiles.length === 0 ? 'repair' : 'regression'
  const result = {
    app: app.name,
    proof,
    base,
    head: dirty ? `${head} with uncommitted changes` : head,
    specs,
    testFiles: testFiles.map(c => c.path),
    productFiles,
    ignoredFiles: ignored,
    unexercised: unexercisedFiles(repo, e2eRoot, specs, testFiles.filter(c => !c.deleted).map(c => c.path), configFile),
  }

  // The steps until the install take no signal: check it between them, so that an aborted proof creates nothing more.
  signal?.throwIfAborted()
  const temp = await mkdtemp(join(tmpdir(), PROOF_DIR))
  active.set(temp, repo)
  const checkouts = { base: join(temp, 'base'), change: join(temp, 'change') }
  try {
    await writeFile(join(temp, 'pid'), String(process.pid))
    log(`checkouts of ${base.slice(0, 12)}: base with ${proof === 'repair' ? 'its own tests' : `${testFiles.length} test files`}, change with ${changes.length} changed files`)
    try {
      await prepareCheckout(repo, base, proof === 'repair' ? [] : testFiles, checkouts.base, signal)
      await prepareCheckout(repo, base, changes, checkouts.change, signal)
    }
    catch (error) {
      signal?.throwIfAborted()
      const failed: TestRun = { label: 'checkout', runner, outcome: 'error', tests: [], gaps: [], error: `checkout failed: ${(error as Error).message}` }
      return { ...result, ...evaluate(failed, [], { specs: [], tests: options.tests }), runs: [failed] }
    }
    // A repair runs the base's own tests: the specs that exist there. A spec new on the change has nothing to repair.
    const baseSpecs = proof === 'repair' ? specs.filter(spec => existsSync(join(checkouts.base, spec))) : specs
    if (baseSpecs.length === 0)
      return { ...result, verdict: 'not-proven', reasons: ['none of the specs exists on the base commit: a repair proof runs the base\'s own tests, and new specs have none to repair'], proving: [], tests: [], gaps: [], runs: [] }
    log('installing dependencies in both checkouts')
    const [baseInstall, changeInstall] = await both(installCheckout(checkouts.base, scoped, runner, 'base', signal), installCheckout(checkouts.change, scoped, runner, 'change', signal))
    if (baseInstall || changeInstall) {
      const failed = [baseInstall, changeInstall].filter((r): r is TestRun => r !== undefined)
      return { ...result, ...evaluate(failed[0]!, failed.slice(1), { specs: [], tests: options.tests }), runs: failed }
    }

    const inRoot = (list: string[]): string[] => list.map(spec => posix.relative(e2eRoot === '.' ? '' : e2eRoot, spec))
    const runOn = (dir: string, label: string, list = specs): Promise<TestRun> => {
      log(`${label}: running ${list.length} spec(s)`)
      return runTests({ target: scoped, app, checkout: dir, specs: list, label, signal }).then((run) => {
        log(`${label}: ${run.outcome}${run.outcome === 'completed' ? `, ${run.tests.filter(t => t.state === 'failed').length} of ${run.tests.length} tests failed` : ''}`)
        return run
      })
    }
    const [baseRun, first] = options.parallel === false
      ? [await runOn(checkouts.base, 'base', baseSpecs), await runOn(checkouts.change, 'change 1')]
      : await both(runOn(checkouts.base, 'base', baseSpecs), runOn(checkouts.change, 'change 1'))
    // A second run on the change catches flaky tests. Skipped when the first round already decides: a run did not
    // complete, or the base gives the change nothing to prove (no test failed in its own body; for a repair, the base
    // passes).
    const runs = [baseRun, first]
    const decided = proof === 'repair'
      ? baseRun.outcome === 'build-failed' || baseFailures(baseRun, inRoot(baseSpecs)).length === 0
      : baseRun.outcome !== 'completed' || !baseRun.tests.some(t => t.state === 'failed' && t.failedIn === 'test')
    if (first.outcome === 'completed' && !decided)
      runs.push(await runOn(checkouts.change, 'change 2'))
    const evaluation = proof === 'repair'
      ? evaluateRepair(baseRun, runs.slice(1), { specs: inRoot(specs), baseSpecs: inRoot(baseSpecs), tests: options.tests })
      : evaluate(baseRun, runs.slice(1), { specs: inRoot(specs), tests: options.tests })
    return { ...result, ...evaluation, runs }
  }
  finally {
    await discard(repo, temp)
  }
}
