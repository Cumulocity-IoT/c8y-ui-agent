import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkCredentials, openWorld, pullWorld, readWorld, sealWorld, worldBlob, WorldError, worldPath, worldPlan } from '../src/world'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'world-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function config(yaml: string): void {
  mkdirSync(join(dir, '.c8y-agent'), { recursive: true })
  writeFileSync(join(dir, '.c8y-agent/config.yml'), yaml)
}

describe('worldPlan', () => {
  it('reads world.pull, and nothing without it', () => {
    expect(worldPlan(dir)).toBeUndefined()
    config('world:\n  file: test/world.json\n')
    expect(worldPlan(dir)).toBeUndefined()
    config('world:\n  pull:\n    command: pnpm run e2e:world:pull\n    environment: c8y-ui-agent-world\n')
    expect(worldPlan(dir)).toEqual({ command: 'pnpm run e2e:world:pull', environment: 'c8y-ui-agent-world' })
  })

  it('rejects an incomplete or unknown world.pull, and an environment name that is not plain', () => {
    config('world:\n  pull:\n    command: ""\n    environment: "a\\nb"\n    secrets: [X]\n')
    expect(() => worldPlan(dir)).toThrow(WorldError)
    try {
      worldPlan(dir)
    }
    catch (error) {
      expect((error as Error).message).toContain('world.pull.command')
      expect((error as Error).message).toContain('world.pull.environment')
      expect((error as Error).message).toContain('world.pull.secrets is not a key')
    }
    config('world:\n  pull: pnpm run pull\n')
    expect(() => worldPlan(dir)).toThrow(/must be a mapping/)
    config('world: [\n')
    expect(() => worldPlan(dir)).toThrow(/not valid YAML/)
  })
})

describe('worldPath', () => {
  it('takes the profile\'s world file inside the repository only', () => {
    expect(worldPath(dir, { world: { file: 'test/mock/w.json', exists: false } })).toBe(join('test', 'mock', 'w.json'))
    expect(() => worldPath(dir, {})).toThrow(/names no world file/)
    expect(() => worldPath(dir, { world: { file: '../w.json' } })).toThrow(/not inside the repository/)
    expect(() => worldPath(dir, { world: { file: '/etc/w.json' } })).toThrow(/not inside the repository/)
    expect(worldPath(dir, { world: { file: join(dir, 'w.json') } })).toBe('w.json')
    expect(worldPath(dir, { world: { file: '..w.json' } })).toBe('..w.json')
  })
})

describe('pullWorld', () => {
  const plan = (command: string): { command: string, environment: string } => ({ command, environment: 'e' })
  const env = { PATH: process.env.PATH, C8Y_HOST: 'h', C8Y_TOKEN: 't' }

  it('runs the command at the repository root with the given environment, and checks the file', () => {
    pullWorld({ dir, plan: plan('mkdir -p t && printf \'{"tenant":"%s"}\' "$C8Y_HOST" > t/w.json'), world: 't/w.json', env })
    expect(readWorld(dir, 't/w.json').toString()).toBe('{"tenant":"h"}')
  })

  it('needs a host, and a token or a user and password, before it runs anything', () => {
    expect(() => checkCredentials({ C8Y_HOST: 'h', C8Y_USER: 'u', C8Y_PASSWORD: 'p' }, 'e')).not.toThrow()
    expect(() => checkCredentials({ C8Y_HOST: 'h', C8Y_USER: 'u' }, 'world')).toThrow(/the environment world needs the secrets C8Y_UI_AGENT_HOST.*the caller workflow must pass these names/)
    expect(() => pullWorld({ dir, plan: plan('echo {} > w.json'), world: 'w.json', env: { PATH: process.env.PATH, C8Y_TOKEN: 't' } })).toThrow(WorldError)
    expect(() => readWorld(dir, 'w.json')).toThrow(/wrote no w.json/)
  })

  it('fails on a failed command, a missing file, and a file that is no world, without quoting the file', () => {
    expect(() => pullWorld({ dir, plan: plan('exit 4'), world: 'w.json', env })).toThrow(/exited with 4/)
    expect(() => pullWorld({ dir, plan: plan('true'), world: 'w.json', env })).toThrow(/wrote no w.json/)
    expect(() => pullWorld({ dir, plan: plan('echo \'{"site": "Secret"\' > w.json'), world: 'w.json', env })).toThrow(/^w.json is not JSON$/)
    expect(() => pullWorld({ dir, plan: plan('echo [] > w.json'), world: 'w.json', env })).toThrow(/is not a world/)
  })

  it('names the world\'s git blob', () => {
    writeFileSync(join(dir, 'w.json'), '{}\n')
    expect(worldBlob(dir, 'w.json')).toBe('0967ef424bce6791893e9a57bb952f80fd536e93')
  })

  it('does not follow a link out of the repository', () => {
    const outside = mkdtempSync(join(tmpdir(), 'world-outside-'))
    try {
      writeFileSync(join(outside, 'w.json'), '{}')
      symlinkSync(outside, join(dir, 'linked'))
      expect(() => readWorld(dir, 'linked/w.json')).toThrow(/not inside the repository/)
      symlinkSync(join(outside, 'w.json'), join(dir, 'w.json'))
      expect(() => readWorld(dir, 'w.json')).toThrow(/is not a file/)
    }
    finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('sealWorld and openWorld', () => {
  const context = { secret: 'sk-test', repository: 'o/r', runId: '42' }
  const world = Buffer.from(JSON.stringify({ managedObjects: [{ id: '1', name: 'Site' }] }))

  it('opens in the same run with the same secret only', () => {
    const sealed = sealWorld(world, context)
    expect(sealed.includes(Buffer.from('Site'))).toBe(false)
    expect(openWorld(sealed, context).equals(world)).toBe(true)
    expect(() => openWorld(sealed, { ...context, runId: '43' })).toThrow(/does not open/)
    expect(() => openWorld(sealed, { ...context, secret: 'other' })).toThrow(/does not open/)
    const changed = Buffer.from(sealed)
    changed[changed.length - 1]! ^= 1
    expect(() => openWorld(changed, context)).toThrow(/does not open/)
    expect(() => openWorld(Buffer.from('{}'), context)).toThrow(/not a sealed world/)
    expect(() => sealWorld(world, { ...context, secret: '' })).toThrow(/no secret/)
  })
})
