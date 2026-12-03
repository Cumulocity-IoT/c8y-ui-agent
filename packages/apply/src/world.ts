// The prepare job (D8): the world the emulator serves, pulled from a tenant with the repository's own command, in a
// job that holds the tenant's credentials and nothing the agent can reach. The agent job gets the world, sealed for
// the run, never the credentials. See docs/workflow.md.
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { parse as parseYaml } from 'yaml'

export const WORLD_LIMITS = { bytes: 200 * 1024 * 1024 }

/** A GitHub environment name that can go into a step output: no line breaks, nothing a shell or YAML would read. */
const ENVIRONMENT = /^[\w .-]{1,100}$/

export class WorldError extends Error {
  override name = 'WorldError'
}

export interface WorldPlan {
  /** The repository's command that writes the world file, run at the repository root. */
  command: string
  /** The GitHub environment with the tenant's credentials. */
  environment: string
}

/**
 * `world.pull` of `.c8y-agent/config.yml` in the checkout of the default branch: undefined without one. An invalid
 * `world.pull` is a WorldError, which the workflow reports on the issue.
 */
export function worldPlan(dir: string): WorldPlan | undefined {
  let source: string
  try {
    source = readFileSync(resolve(dir, '.c8y-agent/config.yml'), 'utf8')
  }
  catch {
    return undefined
  }
  let config: unknown
  try {
    config = parseYaml(source)
  }
  catch (error) {
    throw new WorldError(`.c8y-agent/config.yml is not valid YAML: ${(error as Error).message.split('\n')[0]}`)
  }
  const pull = (config as { world?: { pull?: unknown } } | null)?.world?.pull
  if (pull === undefined || pull === null)
    return undefined
  const { command, environment, ...rest } = (typeof pull === 'object' && !Array.isArray(pull) ? pull : {}) as Record<string, unknown>
  const errors: string[] = []
  if (typeof pull !== 'object' || Array.isArray(pull))
    errors.push('world.pull must be a mapping with command and environment')
  if (typeof command !== 'string' || command.trim() === '')
    errors.push('world.pull.command must be the command that writes the world file')
  if (typeof environment !== 'string' || !ENVIRONMENT.test(environment))
    errors.push('world.pull.environment must name the GitHub environment with the tenant\'s credentials (letters, digits, space, ".", "_", "-")')
  for (const key of Object.keys(rest))
    errors.push(`world.pull.${key} is not a key`)
  if (errors.length > 0 || typeof command !== 'string' || typeof environment !== 'string')
    throw new WorldError(`.c8y-agent/config.yml: ${errors.join('; ')}`)
  return { command, environment }
}

/** The world file, from the profile (`c8y-ui-workbench profile`): inside the checkout, as a path relative to it. */
export function worldPath(dir: string, profile: unknown): string {
  const file = (profile as { world?: { file?: unknown } } | null)?.world?.file
  if (typeof file !== 'string' || file === '')
    throw new WorldError('the profile names no world file: set world.file in .c8y-agent/config.yml, or world in c8y-ui.json')
  const inside = relative(resolve(dir), resolve(dir, file))
  if (inside === '' || outside(inside))
    throw new WorldError(`the world file ${file} is not inside the repository`)
  return inside
}

/** A relative path that leaves its directory (`../x`), not a name that starts with two dots (`..x.json`). */
const outside = (path: string): boolean => path === '..' || path.startsWith(`..${sep}`) || resolve(path) === path

/** The credentials the pull step maps to go-c8y-cli's names: a host, and a token or a user and password. */
export function checkCredentials(env: NodeJS.ProcessEnv, environment: string): void {
  if (!env.C8Y_HOST || !(env.C8Y_TOKEN || (env.C8Y_USER && env.C8Y_PASSWORD))) {
    throw new WorldError(`the environment ${environment} needs the secrets C8Y_UI_AGENT_HOST, and C8Y_UI_AGENT_TOKEN or C8Y_UI_AGENT_USER and C8Y_UI_AGENT_PASSWORD; the caller workflow must pass these names under secrets, or they are empty here (docs/workflow.md, The world). A misspelled environment name gets an empty environment`)
  }
}

/**
 * Runs the pull command at the repository root, with the environment it is given (the tenant's credentials), and
 * checks the world file it wrote. The command's output goes to stderr.
 */
export function pullWorld(options: { dir: string, plan: WorldPlan, world: string, env?: NodeJS.ProcessEnv }): void {
  checkCredentials(options.env ?? process.env, options.plan.environment)
  const run = spawnSync('sh', ['-c', options.plan.command], { cwd: options.dir, env: options.env ?? process.env, stdio: ['ignore', process.stderr, process.stderr] })
  if (run.error)
    throw new WorldError(`the pull command did not start: ${run.error.message}`)
  if (run.status !== 0)
    throw new WorldError(`the pull command exited with ${run.status ?? run.signal}: ${options.plan.command}`)
  readWorld(options.dir, options.world)
}

/** The world file's bytes, after the checks: a regular file inside the checkout, at most 200 MB, a JSON object. */
export function readWorld(dir: string, world: string): Buffer {
  const path = resolve(dir, world)
  let stat
  try {
    stat = lstatSync(path)
  }
  catch {
    throw new WorldError(`the pull command wrote no ${world}`)
  }
  if (!stat.isFile())
    throw new WorldError(`${world} is not a file`)
  // A link out of the checkout passes lstat's isFile only for the link itself; realpath catches a linked directory.
  if (outside(relative(realpathSync(dir), realpathSync(path))))
    throw new WorldError(`${world} is not inside the repository`)
  if (stat.size > WORLD_LIMITS.bytes)
    throw new WorldError(`${world}: ${stat.size} bytes, at most ${WORLD_LIMITS.bytes}`)
  const bytes = readFileSync(path)
  let value: unknown
  try {
    value = JSON.parse(bytes.toString('utf8'))
  }
  catch {
    // Not the parser's message: it quotes the file, which is tenant data, into a public log.
    throw new WorldError(`${world} is not JSON`)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new WorldError(`${world} is not a world: a JSON object`)
  return bytes
}

/**
 * Seal and open: the world goes from the prepare job to the agent job as an artifact, which anyone who can read a
 * public repository can download. AES-256-GCM with a key derived from a secret both jobs have (the model key) and the
 * run, so the artifact is useless outside the run. Format: magic, salt (16), IV (12), tag (16), gzipped ciphertext.
 */
const MAGIC = Buffer.from('C8YW1')

export interface SealContext {
  /** The secret the key comes from. */
  secret: string
  /** `owner/name` and the workflow run's id: a sealed world opens only in its own run. */
  repository: string
  runId: string
}

function key(context: SealContext, salt: Buffer): Buffer {
  if (!context.secret)
    throw new WorldError('no secret to seal the world with: the workflow passes ANTHROPIC_API_KEY')
  if (!context.repository || !context.runId)
    throw new WorldError('GITHUB_REPOSITORY and GITHUB_RUN_ID must be set')
  return Buffer.from(hkdfSync('sha256', context.secret, salt, `c8y-ui-agent world v1 ${context.repository} ${context.runId}`, 32))
}

export function sealWorld(bytes: Buffer, context: SealContext): Buffer {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(context, salt), iv)
  const data = Buffer.concat([cipher.update(gzipSync(bytes)), cipher.final()])
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), data])
}

export function openWorld(sealed: Buffer, context: SealContext): Buffer {
  const head = MAGIC.length
  if (sealed.length < head + 44 || !sealed.subarray(0, head).equals(MAGIC))
    throw new WorldError('not a sealed world')
  const salt = sealed.subarray(head, head + 16)
  const decipher = createDecipheriv('aes-256-gcm', key(context, salt), sealed.subarray(head + 16, head + 28))
  decipher.setAuthTag(sealed.subarray(head + 28, head + 44))
  let zipped: Buffer
  try {
    zipped = Buffer.concat([decipher.update(sealed.subarray(head + 44)), decipher.final()])
  }
  catch {
    throw new WorldError('the sealed world does not open: another run, another secret, or a changed file')
  }
  try {
    return gunzipSync(zipped, { maxOutputLength: WORLD_LIMITS.bytes })
  }
  catch {
    throw new WorldError(`the sealed world is larger than ${WORLD_LIMITS.bytes} bytes, or broken`)
  }
}

/** The world's git blob id in the checkout, for the apply job's rule that no commit adds it (D8). */
export function worldBlob(dir: string, world: string): string {
  const run = spawnSync('git', ['hash-object', '--no-filters', '--', world], { cwd: dir, encoding: 'utf8' })
  if (run.status !== 0)
    throw new WorldError(`git hash-object ${world} failed: ${run.stderr.trim()}`)
  return run.stdout.trim()
}
