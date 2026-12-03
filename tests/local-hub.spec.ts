/** Integration of the local entry: a real bare hub, the request tool, duplicates, follow-ups, a restart, and the worker's directory. */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import type { Store } from '../src/app/store.ts'
import { ticketStage } from '../src/core/index.ts'
import { writeEnvironment, workerGitConfig } from '../src/infra/environment.ts'
import { ticketEnvironment } from '../src/app/execution-environment.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { createLocalKind } from '../src/sources/local.ts'
import { hubGit } from '../src/infra/local-git.ts'
import { SettingsSchema } from '../src/policy.ts'
import { testLocalDeployment } from './fixtures/deployment.ts'
import { startRuntime } from './fixtures/host.ts'
import { gitEnv } from './fixtures/git.ts'

vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: gitEnv() })
/** Creates a bare hub whose `main` branch has one commit and returns the hub path and its commit. */
async function hub(directory: string): Promise<{ hub: string; sha: string }> {
  const bare = join(directory, 'project.git')
  await git(directory, 'init', '--bare', bare)
  await git(directory, 'init', '-q', 'work')
  writeFileSync(join(directory, 'work', 'README.md'), 'hello\n')
  await git(join(directory, 'work'), 'add', '.')
  await git(join(directory, 'work'), '-c', 'user.name=Seed', '-c', 'user.email=seed@local', 'commit', '-qm', 'init')
  await git(join(directory, 'work'), 'push', '-q', bare, 'HEAD:refs/heads/main')
  return { hub: bare, sha: (await git(join(directory, 'work'), 'rev-parse', 'main')).stdout.trim() }
}
/** Subprocess answers for a local setup: the hub probes and the environment checks, which the simulated host runs in-process. */
const localAnswers = (bare: string, sha: string): Record<string, string> => ({
  [`git --git-dir=${bare} rev-parse --is-bare-repository`]: 'true\n',
  [`git --git-dir=${bare} rev-parse --verify refs/heads/main`]: `${sha}\n`,
  'git config -z --show-origin --get-all credential.https://github.com.helper': '',
  'git config --get user.useConfigOnly': 'true\n',
  'git config --get user.name': 'Local Bot\n',
  'git config --get user.email': 'bot@local\n',
  'git config --get-regexp ^filter\\.lfs\\.': 'filter.lfs.clean git-lfs clean -- %f\n',
})
const localConfig = (bare: string) => ({ hub: bare, base: 'main', branchPrefix: 'ticket/', operator: 'operator',
  authorName: 'Local Bot', authorEmail: 'bot@local' })
const seedLocal = (bare: string, allow = true) => (store: Store) => {
  const settings = store.settings()
  store.saveSettings(SettingsSchema.parse({ ...settings, sources: { local: { enabled: true, config: localConfig(bare) } },
    policy: { ...settings.policy, sources: { local: { allowed: allow ? [{ id: 'operator' }] : [] } } } }))
}
const startLocal = async (directory: string, bare: string, sha: string, seed: boolean, allow = true) =>
  startRuntime(seed ? seedLocal(bare, allow) : undefined, { mode: 'local', kinds: [], answers: localAnswers(bare, sha), directory })
const request = async (host: Awaited<ReturnType<typeof startLocal>>, args: Record<string, unknown>) =>
  await host.runTool(host.runtime.masterId, 'orchestrator_request', args) as Record<string, unknown>

describe('the local entry, end to end on a real bare hub', () => {
  it('records the operator\'s request, starts its ticket, and answers retries, follow-ups and restarts without duplicates', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'local-hub-'))
    const scratch = mkdtempSync(join(tmpdir(), 'local-hub-src-'))
    const { hub: bare, sha } = await hub(scratch)
    let first: Awaited<ReturnType<typeof startLocal>> | undefined
    let second: Awaited<ReturnType<typeof startLocal>> | undefined
    try {
      first = await startLocal(directory, bare, sha, true)
      // The local kind is registered by the Runtime itself, before HTTP routes.
      expect(first.runtime.sources.kind('local')).toBeDefined()
      expect(first.runtime.sources.instance('local')?.config).toMatchObject({ hub: bare })
      const accepted = await request(first, { request: 'Add a README', worktree_name: 'add-readme' })
      expect(accepted).toMatchObject({ state: 'accepted', decision: 'accept', ticket: { title: 'Add a README' } })
      const triggerId = String(accepted.trigger_id)
      const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
      expect(String(accepted.thread)).toMatch(/^local:[0-9a-f]{8}$/)
      const trigger = first.runtime.store.triggers.get(triggerId)!
      expect(trigger).toMatchObject({ source: 'local', human: true, addressed: 'direct', actor: { source: 'local', id: 'operator' },
        threads: [{ source: 'local', id: String(accepted.thread).slice('local:'.length) }] })
      expect(first.runtime.store.decisions.byThread(String(accepted.thread))[0]).toMatchObject({ kind: 'accept', ticketId })
      // The state view carries the local mode facts, and GET sources lists the local card with its configuration.
      const state = await first.api('GET', 'state')
      expect(state.body.setup).toMatchObject({ mode: 'local', accounts: { mode: 'local', local: { hub: bare, upstream: '', base: 'main',
        operator: 'operator', authorName: 'Local Bot', authorEmail: 'bot@local' } } })
      const sources = await first.api('GET', 'sources')
      const localCard = (sources.body as unknown as { id: string; installed: boolean; enabled: boolean; state: string }[])
        .find(source => source.id === 'local')
      expect(localCard).toMatchObject({ installed: true, enabled: true, state: 'ready' })
      const settings = await first.api('GET', 'settings')
      const localBlock = (settings.body.sources as { id: string; value: { config: { hub: string } }; restarts: string[] }[])
        .find(source => source.id === 'local')
      expect(localBlock).toMatchObject({ value: { config: { hub: bare } } })
      expect(localBlock!.restarts).toEqual(['hub', 'upstream', 'base', 'branchPrefix', 'operator', 'authorName', 'authorEmail'])
      // A retry of the same call is the same Trigger and the same ticket.
      expect(await request(first, { request: 'Add a README', worktree_name: 'add-readme' }))
        .toMatchObject({ state: 'duplicate', decision: 'accept', ticket: { ticket_id: ticketId } })
      // A new message on the same thread reaches the ticket's worker instead of starting another ticket.
      const followup = await request(first, { request: 'Also add a licence', thread: accepted.thread })
      expect(followup).toMatchObject({ state: 'delivered', ticket: { ticket_id: ticketId }, reason: expect.stringContaining(ticketId) })
      const workerId = `worker-${ticketId}`
      await first.runtime.idle()
      // The follow-up was delivered to the ticket's Session, and the main Session heard nothing of its own request
      // (no follow_up relay, and the thread label still names the first message).
      expect(first.relays(workerId).some(item => item.trigger_id === followup.trigger_id)).toBe(true)
      expect(first.relays(first.runtime.masterId).filter(item => item.kind === 'follow_up')).toEqual([])
      expect(first.runtime.store.threads.get(String(accepted.thread))?.meta.label).toBe('Add a README')
      // The same follow-up again is a duplicate that still names the ticket its worker decides on.
      expect(await request(first, { request: 'Also add a licence', thread: accepted.thread }))
        .toMatchObject({ state: 'duplicate', ticket: { ticket_id: ticketId }, reason: expect.stringContaining(ticketId) })
      // accept:false records the request for Eval without starting it.
      expect(await request(first, { request: 'Think about the colours', accept: false })).toMatchObject({ state: 'queued' })
      // The executor prepared the ticket's directory in the local state directory.
      await first.runtime.idle()
      const ticket = first.runtime.store.tickets.get(ticketId)!
      expect(ticket.execution?.directory).toBe(join(directory, 'work', ticket.execution?.name ?? ''))
      expect(existsSync(ticket.execution!.directory)).toBe(true)
      // The worker's report ends a local ticket as completed: no pull request, no person/review stage.
      expect(first.tools.get(workerId)).toBeDefined()
      expect(await first.runTool(workerId, 'orchestrator_report', { state: 'ready', summary: 'Added the README' }))
        .toMatchObject({ reported: true })
      await first.runtime.idle()
      // The report reaches the main Session as a worker_report relay.
      expect(first.relays(first.runtime.masterId).some(item => item.kind === 'worker_report')).toBe(true)
      const ended = first.runtime.store.tickets.get(ticketId)!
      expect(ended.ended?.outcome).toBe('completed')
      expect(ticketStage(ended)).toMatchObject({ stage: 'ended' })
      // The worker gh shim fails with the local-mode explanation instead of reaching a GitHub account.
      const gh = await exec(join(directory, 'worker-bin', 'gh'), []).catch((error: { code?: number; stderr?: string }) => error)
      expect(gh).toMatchObject({ code: 1 })
      expect(String(gh.stderr)).toContain('local mode')
      await first.stop(); first = undefined
      // Restarting on the same state directory keeps the Trigger, so the same call is still a duplicate.
      second = await startLocal(directory, bare, sha, false)
      expect(await request(second, { request: 'Add a README', worktree_name: 'add-readme' }))
        .toMatchObject({ state: 'duplicate', ticket: { ticket_id: ticketId } })
      expect(second.runtime.store.tickets.list().length).toBe(1)
    } finally {
      if (first) await first.stop()
      if (second) await second.stop()
      rmSync(directory, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe('an inadmissible local request', () => {
  it('reports the recorded Trigger instead of failing the call, and orchestrator_route can accept it after the operator is added', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'local-hub-refused-'))
    const scratch = mkdtempSync(join(tmpdir(), 'local-hub-refused-src-'))
    const { hub: bare, sha } = await hub(scratch)
    let host: Awaited<ReturnType<typeof startLocal>> | undefined
    try {
      host = await startLocal(directory, bare, sha, true, false)
      const refused = await request(host, { request: 'Fix the button' })
      expect(refused).toMatchObject({ state: 'refused', thread: expect.stringMatching(/^local:/) })
      expect(String(refused.reason)).toContain(String(refused.trigger_id))
      expect(String(refused.reason)).toContain('allowed users of the local Source')
      expect(String(refused.reason)).not.toMatch(/try again|retry/i)
      // The request is stored: the tool says to fix the Policy and route that Trigger, not to send the call again.
      expect(host.runtime.store.triggers.get(String(refused.trigger_id))).toBeDefined()
      const settings = host.runtime.store.settings()
      host.runtime.store.saveSettings(SettingsSchema.parse({ ...settings, policy: { ...settings.policy,
        sources: { ...settings.policy.sources, local: { ...(settings.policy.sources.local ?? {}), allowed: [{ id: 'operator' }] } } } }))
      const routed = await host.route({ kind: 'accept', trigger_id: refused.trigger_id, title: 'Fix the button',
        worktree_name: 'fix-button', acknowledgement: 'ok' })
      expect(routed).toMatchObject({ decision: 'accept', ticket: expect.objectContaining({ ticket_id: expect.any(String) }) })
      expect(host.runtime.store.tickets.list()).toHaveLength(1)
    } finally {
      if (host) await host.stop()
      rmSync(directory, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe('the real clone template', () => {
  it('prepares a ticket directory, checks out its branch, and lands the configured author commit in the hub', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'local-prepare-'))
    const scratch = mkdtempSync(join(tmpdir(), 'local-prepare-src-'))
    const { hub: bare } = await hub(scratch)
    try {
      const stateDir = join(directory, 'state')
      mkdirSync(stateDir)
      // The environment setup writes: the worker git configuration carries the commit identity.
      const deployment = testLocalDeployment({ stateDir, local: { ...testLocalDeployment().local, hub: bare } })
      await writeEnvironment(deployment, [])
      const template = hubGit({ hub: bare, base: 'main', branchPrefix: 'ticket/' }, async () => '').prepareTemplate()
      const parent = join(directory, 'work')
      mkdirSync(parent)
      // The environment the Executor passes to prepare: same variables, built by the same function.
      const settings = SettingsSchema.parse({ sources: { local: { enabled: true, config: { hub: bare, upstream: '', base: 'main',
        branchPrefix: 'ticket/', operator: 'operator', authorName: deployment.local.authorName, authorEmail: deployment.local.authorEmail } } } })
      const sources = new SourceRegistry(() => settings)
      sources.register(createLocalKind({ relay: () => {}, readThread: async () => ({ messages: [], body: {} }) }))
      const variables = ticketEnvironment({ deployment, sources, settings,
        ticket: { id: 'ticket-1', execution: { name: 'demo-ticket', directory: join(parent, 'demo-ticket'), assignment: '' } } as never })
      const env = { ...gitEnv(), GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1', GIT_ASKPASS: '', GIT_TERMINAL_PROMPT: '0',
        ...Object.fromEntries(variables.map(variable => [variable.key, variable.value])) }
      await exec('sh', ['-c', template], { cwd: parent, env })
      const ticket = join(parent, 'demo-ticket')
      expect(existsSync(ticket)).toBe(true)
      expect((await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ticket, env })).stdout.trim()).toBe('ticket/demo-ticket')
      expect((await exec('git', ['config', '--get', 'user.email'], { cwd: ticket, env })).stdout.trim()).toBe(deployment.local.authorEmail)
      writeFileSync(join(ticket, 'CHANGE.md'), 'a local change\n')
      await exec('git', ['add', '.'], { cwd: ticket, env })
      await exec('git', ['commit', '-qm', 'Add a change'], { cwd: ticket, env })
      await exec('git', ['push', '-q', 'origin', 'HEAD:refs/heads/ticket/demo-ticket'], { cwd: ticket, env })
      const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: ticket, env })).stdout.trim()
      expect((await exec('git', ['rev-parse', '--verify', 'refs/heads/ticket/demo-ticket'], { cwd: bare, env })).stdout.trim()).toBe(head)
      expect((await exec('git', ['log', '-1', '--format=%an <%ae>', 'ticket/demo-ticket'], { cwd: bare, env })).stdout.trim())
        .toBe(`${deployment.local.authorName} <${deployment.local.authorEmail}>`)
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
