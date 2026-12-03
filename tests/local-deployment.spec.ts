/** Tests local deployment resolution, the local worker environment, and the mode dispatch of setup and its checks. */
import { execFile, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Setup, setupChanged } from '../src/app/setup.ts'
import {
  githubDeployment, LocalConfigSchema, resolveDeployment, resolveLocal, SETUP_FIELDS,
  type DeploymentMode, type Probe,
} from '../src/deployment.ts'
import { verifyEnvironment, workerBin, workerGitConfig, writeEnvironment } from '../src/infra/environment.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { SetupError as SetupFailure } from '../src/setup.ts'
import { testLocalDeployment, testMachine } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

// Git subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
const signal = new AbortController().signal
let dir: string

// The OS user name is the default operator. A mutable stand-in makes both the default and the empty-name branch reachable.
const os = vi.hoisted(() => ({ username: 'operator' }))
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, userInfo: () => ({ username: os.username, uid: 0, gid: 0, shell: null, homedir: '/tmp' }) }
})

const git = (...args: string[]) => exec('git', args, { cwd: dir, env: gitEnv() })
/** A real probe that runs git the way setup does, outside the DSH subprocess runtime. */
const probe: Probe = async argv => (await exec(argv[0]!, argv.slice(1), { cwd: dir, env: gitEnv() })).stdout
/** Creates a bare hub whose `main` branch has one commit and returns the hub path. */
async function hub(): Promise<string> {
  const bare = join(dir, 'project.git')
  await git('init', '--bare', bare)
  await git('init', '-q', join(dir, 'work'))
  writeFileSync(join(dir, 'work', 'README.md'), 'hello\n')
  await git('-C', join(dir, 'work'), 'add', '.')
  await git('-C', join(dir, 'work'), '-c', 'user.name=Seed', '-c', 'user.email=seed@local', 'commit', '-qm', 'init')
  await git('-C', join(dir, 'work'), 'push', '-q', bare, 'HEAD:refs/heads/main')
  return bare
}
/** Minimal SubprocessRuntime backed by child_process.spawn with the agent's isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
const settingsOf = (sources: Record<string, { enabled?: boolean; config?: Record<string, unknown> }>): Settings =>
  SettingsSchema.parse({ sources })
const machine = () => testMachine({ stateDir: dir })
const setupFor = (mode: DeploymentMode, installed: (id: string) => boolean = () => false): Setup => new Setup({
  context: { subprocess: subprocess(workerGitConfig(dir)), logger: { warn: () => {} } } as unknown as Context,
  machine: machine(),
  lifetime: signal, restart: () => {}, mode, sources: { installed },
})
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'local-deployment-')); os.username = 'operator' })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('resolveLocal', () => {
  it('reports a configuration check for each failing condition, always at place local', async () => {
    const bare = await hub()
    await mkdirSync(join(dir, 'plain'))
    const emptyHub = join(dir, 'empty.git')
    await git('init', '--bare', emptyHub)
    const needs = (code: string, config: Record<string, unknown>, values: Record<string, string> = {}) =>
      expect(resolveLocal(machine(), config, probe)).rejects.toMatchObject({ place: 'local', code, values })
    await needs('localHubUnset', {})
    await needs('localHubNotAbsolute', { hub: 'project.git' }, { hub: 'project.git' })
    await needs('localHubUnreadable', { hub: join(dir, 'missing.git') }, { hub: join(dir, 'missing.git') })
    await needs('localHubNotBare', { hub: join(dir, 'plain') }, { hub: join(dir, 'plain') })
    await needs('localBaseMissing', { hub: emptyHub, base: 'main' }, { base: 'main' })
    os.username = ''
    await needs('localOperatorUnset', { hub: bare })
    os.username = 'operator'
    await needs('localAuthorInvalid', { hub: bare, operator: 'op', authorEmail: 'not-an-email' }, { email: 'not-an-email' })
  })
  it('resolves the operator, the commit identity and the base commit', async () => {
    const bare = await hub()
    const resolved = await resolveLocal(machine(), { hub: bare, operator: 'op', base: 'main' }, probe)
    expect(resolved).toMatchObject({ mode: 'local',
      local: { hub: bare, upstream: '', base: 'main', branchPrefix: 'ticket/', operator: 'op', authorName: 'op', authorEmail: 'op@localhost' } })
    expect(resolved.local.baseSha).toBe((await git('-C', bare, 'rev-parse', 'main')).stdout.trim())
  })
  it('takes the OS user name and derives the author from it when the configuration leaves them empty', async () => {
    const bare = await hub()
    const resolved = await resolveLocal(machine(), { hub: bare }, probe)
    expect(resolved.local).toMatchObject({ operator: 'operator', authorName: 'operator', authorEmail: 'operator@localhost' })
  })
  it('keeps the configured author name and email', async () => {
    const bare = await hub()
    const resolved = await resolveLocal(machine(),
      { hub: bare, operator: 'op', authorName: 'Local Bot', authorEmail: 'bot@example.com' }, probe)
    expect(resolved.local).toMatchObject({ operator: 'op', authorName: 'Local Bot', authorEmail: 'bot@example.com' })
  })
})

describe('local configuration and the GitHub entry', () => {
  it('parses an empty local configuration, which is what the panel reads before setup runs', () => {
    expect(LocalConfigSchema.parse({})).toEqual({ hub: '', upstream: '', base: 'main', branchPrefix: 'ticket/',
      operator: '', authorName: '', authorEmail: '' })
    expect(() => LocalConfigSchema.parse({ hub: '/srv/project.git', extra: true })).toThrow()
    expect(SETUP_FIELDS.local).toEqual(['hub', 'upstream', 'base', 'branchPrefix', 'operator', 'authorName', 'authorEmail'])
  })
  it('keeps resolveDeployment as the GitHub entry with its original signature', async () => {
    const dirname = join(dir, 'bin')
    mkdirSync(dirname)
    const cli = join(dirname, 'gh')
    writeFileSync(cli, `#!/bin/sh\ncase "$*" in\n  "api user") echo '{"login":"agent-bot","id":7}' ;;\n  "api repos/acme/widgets"*) echo '{"name":"acme/widgets","push":true}' ;;\n  *) exit 1 ;;\nesac`)
    chmodSync(cli, 0o755)
    const resolved = await resolveDeployment(machine(), { repository: 'acme/widgets', cli }, probe, `${dirname}:${process.env.PATH}`)
    expect(resolved).toMatchObject({ mode: 'github', repository: 'acme/widgets', github: { login: 'agent-bot' } })
    expect(githubDeployment(resolved)).toBe(resolved)
    expect(() => githubDeployment(testLocalDeployment())).toThrow('requires a GitHub deployment')
  })
  it('changes setup fields when the local Source changes', () => {
    const before = settingsOf({ local: { config: { hub: '/a' } } })
    expect(setupChanged(before, settingsOf({ local: { config: { hub: '/b' } } }))).toBe(true)
    expect(setupChanged(before, settingsOf({ local: { config: { hub: '/a', base: 'dev' } } }))).toBe(true)
  })
})

describe('the worker environment in local mode', () => {
  it('writes the configured commit identity, keeps the empty credential helper, and has no GitHub helper', async () => {
    await writeEnvironment(testLocalDeployment({ stateDir: dir }), [])
    const file = readFileSync(workerGitConfig(dir), 'utf8')
    expect(file).toContain('\tuseConfigOnly = true')
    expect(file).toContain('\tname = "Local Bot"')
    expect(file).toContain('\temail = "bot@localhost"')
    expect(file).toContain('[credential]\n\thelper =')
    expect(file).toContain('[filter "lfs"]')
    expect(file).not.toContain('credential "https://github.com"')
    expect(file).not.toContain('insteadOf')
    expect(file).not.toContain('auth git-credential')
  })
  it('makes gh fail with the local-mode explanation, and blocked commands without a login name', async () => {
    await writeEnvironment(testLocalDeployment({ stateDir: dir }), ['personal-gh'])
    const gh = await exec(join(workerBin(dir), 'gh'), []).catch((error: { code?: number; stderr?: string }) => error)
    expect(gh).toMatchObject({ code: 1 })
    expect(String(gh.stderr)).toContain('local mode')
    expect(String(gh.stderr)).not.toContain('@')
    const blocked = await exec(join(workerBin(dir), 'personal-gh'), []).catch((error: { code?: number; stderr?: string }) => error)
    expect(blocked).toMatchObject({ code: 1 })
    expect(String(blocked.stderr)).toBe('personal-gh is blocked in this installation; local mode has no GitHub account.\n')
  })
  it('passes its own checks, and fails when the identity in the file is not the configured one', async () => {
    const deployment = testLocalDeployment({ stateDir: dir })
    await writeEnvironment(deployment, [])
    const runtime = subprocess(workerGitConfig(dir))
    await expect(verifyEnvironment(deployment, runtime, signal)).resolves.toBeUndefined()
    const file = workerGitConfig(dir)
    writeFileSync(file, readFileSync(file, 'utf8').replace('email = "bot@localhost"', 'email = "other@localhost"'))
    const failure = await verifyEnvironment(deployment, runtime, signal).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(SetupFailure)
    expect(failure).toMatchObject({ place: 'local', code: 'localEnvironmentWrong' })
    if (failure instanceof SetupFailure) expect(failure.values.check).toContain('user.email')
  })
})

describe('setup dispatch by mode', () => {
  it('refuses to start when the GitHub Source is installed and enabled in local mode', async () => {
    const bare = await hub()
    const setup = setupFor('local', id => id === 'github')
    const started = await setup.run(settingsOf({ github: { enabled: true, config: {} }, local: { config: { hub: bare } } }))
    expect(started).toBe(false)
    expect(setup.problem).toMatchObject({ place: 'local', code: 'githubSourceInLocalMode' })
  })
  it('starts with the GitHub Source disabled, resolving the local hub and passing the local checks', async () => {
    const bare = await hub()
    const setup = setupFor('local', id => id === 'github')
    try {
      const started = await setup.run(settingsOf({ github: { enabled: false, config: {} },
        local: { config: { hub: bare, operator: 'op', authorName: 'Local Bot', authorEmail: 'bot@local' } } }))
      expect(started).toBe(true)
      expect(setup.problem).toBeUndefined()
      expect(setup.deployment).toMatchObject({ mode: 'local', local: { hub: bare, authorEmail: 'bot@local' } })
    } finally { setup.restore() }
  })
  it('checks a saved local block with resolveLocal and a saved GitHub block with resolveDeployment', async () => {
    const setup = setupFor('local')
    await expect(setup.checkAccounts('source:local', settingsOf({ local: { config: {} } })))
      .rejects.toMatchObject({ place: 'local', code: 'localHubUnset' })
    await expect(setup.checkAccounts('source:github', settingsOf({ github: { config: {} } })))
      .rejects.toMatchObject({ place: 'github', code: 'repositoryUnset' })
  })
})
