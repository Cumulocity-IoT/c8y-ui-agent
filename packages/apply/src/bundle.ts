// The agent job's last step: its commits since the base, as one git bundle for the apply job. Uncommitted changes are
// not part of the result; with `wip`, a run without result.json keeps them in one more commit, for people only.
import { existsSync, rmSync } from 'node:fs'
import { BUNDLE_LIMITS } from './check'
import { git, GitError, isAncestor, resolve } from './git'

export const WIP_MESSAGE = 'wip: changes the agent did not commit before the run ended'

export interface BundleOptions {
  /** The agent's checkout. */
  dir: string
  /** The commit the run started from. */
  base: string
  /** The bundle file to write. */
  file: string
  /**
   * Commit the changes to tracked files first (the workflow sets it when the run wrote no result.json, which the apply
   * job rejects): the artifact keeps them. Untracked files stay out: they are mostly build and test output.
   */
  wip?: boolean
}

export interface Bundled {
  /** Undefined when the run made no commits: no bundle is written. */
  file?: string
  head: string
  commits: number
  /** Changed files the agent did not commit. */
  uncommitted: string[]
  /** With `wip`: whether the changes to tracked files went into a commit, or why not. */
  wip?: { committed: true } | { committed: false, reason: string }
}

/** The wip commit, unless there is nothing to commit or the bundle would go over its commit limit. */
function commitWip(run: ReturnType<typeof git>, base: string): NonNullable<Bundled['wip']> {
  if (run(['status', '--porcelain', '--untracked-files=no']).trim() === '')
    return { committed: false, reason: 'no changes to tracked files' }
  const commits = Number(run(['rev-list', '--count', `${base}..HEAD`]).trim())
  if (commits >= BUNDLE_LIMITS.commits)
    return { committed: false, reason: `the run has ${commits} commits, the most a bundle may hold` }
  try {
    // No hooks: the repository's commit hooks may not run here, and they are no check of these changes.
    run(['-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--no-verify', '--all', '-m', WIP_MESSAGE])
    return { committed: true }
  }
  catch (error) {
    // A stopped git command can leave a lock or a rebase behind.
    if (!(error instanceof GitError))
      throw error
    return { committed: false, reason: error.message }
  }
}

export function bundle(options: BundleOptions): Bundled {
  const run = git(options.dir)
  const start = resolve(run, 'HEAD')
  if (!start)
    throw new Error(`no commit checked out in ${options.dir}`)
  if (!resolve(run, options.base))
    throw new Error(`the base ${options.base} is not in ${options.dir}`)
  if (!isAncestor(run, options.base, start))
    throw new Error(`HEAD ${start.slice(0, 12)} does not descend from the base ${options.base.slice(0, 12)}`)
  const wip = options.wip ? commitWip(run, options.base) : undefined
  const head = wip?.committed ? resolve(run, 'HEAD')! : start
  const entries = run(['status', '--porcelain', '-z', '--untracked-files=all']).split('\0').filter(Boolean)
  const uncommitted: string[] = []
  for (let i = 0; i < entries.length; i++) {
    uncommitted.push(entries[i]!.slice(3))
    // A rename or copy is followed by its source path.
    if (/^[RC]/.test(entries[i]!))
      i++
  }
  const commits = Number(run(['rev-list', '--count', `${options.base}..${head}`]).trim())
  if (existsSync(options.file))
    rmSync(options.file)
  const extra = wip ? { wip } : {}
  if (commits === 0)
    return { head, commits, uncommitted, ...extra }
  // One head, named HEAD; the base is the bundle's prerequisite, so it holds only the new commits.
  run(['bundle', 'create', '--quiet', options.file, 'HEAD', `^${options.base}`])
  return { file: options.file, head, commits, uncommitted, ...extra }
}
