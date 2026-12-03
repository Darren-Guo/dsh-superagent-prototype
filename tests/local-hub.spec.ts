/** Integration of the local entry: a real bare hub, the request tool, duplicates, follow-ups, a restart, and the worker's directory. */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import type { Store } from '../src/app/store.ts'
import { ticketStage } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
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
const seedLocal = (bare: string) => (store: Store) => {
  const settings = store.settings()
  store.saveSettings(SettingsSchema.parse({ ...settings, sources: { local: { enabled: true, config: localConfig(bare) } },
    policy: { ...settings.policy, sources: { local: { allowed: [{ id: 'operator' }] } } } }))
}
const startLocal = async (directory: string, bare: string, sha: string, seed: boolean) =>
  startRuntime(seed ? seedLocal(bare) : undefined, { mode: 'local', kinds: [], answers: localAnswers(bare, sha), directory })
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
      // A retry of the same call is the same Trigger and the same ticket.
      expect(await request(first, { request: 'Add a README', worktree_name: 'add-readme' }))
        .toMatchObject({ state: 'duplicate', decision: 'accept', ticket: { ticket_id: ticketId } })
      // A new message on the same thread reaches the ticket's worker instead of starting another ticket.
      expect(await request(first, { request: 'Also add a licence', thread: accepted.thread }))
        .toMatchObject({ state: 'delivered', reason: expect.stringContaining(ticketId) })
      // accept:false records the request for Eval without starting it.
      expect(await request(first, { request: 'Think about the colours', accept: false })).toMatchObject({ state: 'queued' })
      // The executor prepared the ticket's directory in the local state directory.
      await first.runtime.idle()
      const ticket = first.runtime.store.tickets.get(ticketId)!
      expect(ticket.execution?.directory).toBe(join(directory, 'work', ticket.execution?.name ?? ''))
      expect(existsSync(ticket.execution!.directory)).toBe(true)
      // The worker's report ends a local ticket as completed: no pull request, no person/review stage.
      const workerId = `worker-${ticketId}`
      expect(first.tools.get(workerId)).toBeDefined()
      expect(await first.runTool(workerId, 'orchestrator_report', { state: 'ready', summary: 'Added the README' }))
        .toMatchObject({ reported: true })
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
