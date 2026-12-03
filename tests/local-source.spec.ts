/** Tests the local Source kind: its Trigger mapping, thread keys, Gate behaviour, environment variables and thread context. */
import { describe, expect, it, vi } from 'vitest'
import { threadKey } from '../src/core/index.ts'
import { LocalConfigSchema } from '../src/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import type { SourceRegistry } from '../src/sources/registry.ts'
import { SourceRegistry as Registry } from '../src/sources/registry.ts'
import { localChannel, localLink } from '../src/sources/local-channel.ts'
import { createLocalKind, localRequestDigest, localThreadKey, localTrigger, SOURCE, type LocalRequest } from '../src/sources/local.ts'
import type { ContextPart } from '../src/sources/kind.ts'
import { testLocalDeployment } from './fixtures/deployment.ts'

const config = LocalConfigSchema.parse({ hub: '/srv/project.git', upstream: 'https://example.com/project.git', base: 'develop',
  branchPrefix: 'agent/', operator: 'operator', authorName: 'Local Bot', authorEmail: 'bot@local' })
const request = (overrides: Partial<LocalRequest> = {}): LocalRequest => ({ request: 'Please fix the button', conversation: 'orchestrator-1', ...overrides })
const host = (readThread: (thread: string, part: string, cursor?: string) => Promise<ContextPart> = async () => ({ messages: [], body: {} })) =>
  ({ relay: vi.fn(), readThread } as never)
const kind = () => createLocalKind(host())
const emptyThread = { key: 'local:abc', ref: { source: SOURCE, id: 'abc' }, createdAt: '2026-09-09T00:00:00Z', subscriptions: [], correlated: [], pending: [], meta: {} }

describe('the local Trigger mapping', () => {
  it('maps the operator\'s request to a human, directly addressed local Trigger', () => {
    const trigger = localTrigger(request(), config, 'operator')
    expect(trigger).toMatchObject({ source: SOURCE, threads: [{ source: SOURCE, id: localThreadKey(request()).slice('local:'.length) }],
      actor: { source: SOURCE, id: 'operator' }, human: true, addressed: 'direct', text: 'Please fix the button',
      channel: { source: SOURCE, thread: localThreadKey(request()), address: { conversation: 'orchestrator-1', thread: localThreadKey(request()) } },
      meta: { conversation: 'orchestrator-1', base: 'develop' } })
    expect(trigger.meta.threadId).toBe(localThreadKey(request()).slice('local:'.length))
    // The model-facing word is thread; the internal meta keeps the same word (C24).
    expect(trigger.meta).not.toHaveProperty('topic')
    expect(trigger.url).toBeUndefined()
    expect(trigger.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })
  it('keys a thread by its content, so a retried call is the same thread and the same Trigger', () => {
    expect(localThreadKey(request())).toMatch(/^local:[0-9a-f]{8}$/)
    expect(localThreadKey(request())).toBe(localThreadKey(request()))
    expect(localTrigger(request(), config, 'operator').id).toBe(localTrigger(request(), config, 'operator').id)
    expect(localThreadKey(request({ thread: 'local:kept' }))).toBe('local:kept')
    expect(localThreadKey(request({ request: 'Please fix the buttons' }))).not.toBe(localThreadKey(request()))
    expect(localThreadKey(request({ conversation: 'orchestrator-2' }))).not.toBe(localThreadKey(request()))
  })
  it('changes the Trigger id with the request, the note, the base, or the continued thread', () => {
    const id = (value: LocalRequest) => localTrigger(value, config, 'operator').id
    expect(id(request({ note: 'a note' }))).not.toBe(id(request()))
    expect(id(request({ base: 'feature' }))).not.toBe(id(request()))
    expect(id(request({ thread: 'local:kept' }))).not.toBe(id(request()))
    expect(id(request({ request: 'Something else' }))).not.toBe(id(request()))
  })
  it('names a default worktree from eight characters of the request digest', () => {
    expect(localRequestDigest('Please fix the button')).toMatch(/^[0-9a-f]{8}$/)
  })
})

describe('the local kind', () => {
  it('listens to everything it produced and observes nothing', () => {
    const registry: SourceRegistry = new Registry(() => SettingsSchema.parse({}))
    registry.register(kind())
    expect(registry.scope({ source: SOURCE, meta: {} })).toEqual({ listened: true, observed: false })
  })
  it('admits an allowed operator\'s direct request as explicit, and refuses a sender off the list', () => {
    const settings = (allowed: { id: string }[]) => SettingsSchema.parse({ policy: { sources: { local: { allowed } } } })
    const policyFor = (allowed: { id: string }[]) => {
      const current = settings(allowed)
      const registry = new Registry(() => current)
      registry.register(kind())
      return settingsPolicy(current, registry)
    }
    const allowed = policyFor([{ id: 'operator' }]).gate(localTrigger(request(), config, 'operator'), emptyThread, [])
    expect(allowed).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'addressed' } })
    const refused = policyFor([]).gate(localTrigger(request(), config, 'operator'), emptyThread, [])
    expect(refused).toMatchObject({ admissible: false, reason: 'not_a_member' })
    const other = policyFor([{ id: 'someone-else' }]).gate(localTrigger(request(), config, 'operator'), emptyThread, [])
    expect(other).toMatchObject({ admissible: false, reason: 'not_a_member' })
  })
  it('fills the six local worker variables, with the Trigger\'s base override winning', () => {
    const deployment = testLocalDeployment()
    const values = kind().environment!.values({ deployment, config: LocalConfigSchema.parse({}), trigger: localTrigger(request(), config, 'operator') })
    expect(values).toEqual({ DSH_SUPERAGENT_LOCAL_HUB: deployment.local.hub, DSH_SUPERAGENT_LOCAL_UPSTREAM: deployment.local.upstream,
      DSH_SUPERAGENT_LOCAL_BASE: 'develop', DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX: deployment.local.branchPrefix,
      DSH_SUPERAGENT_LOCAL_AUTHOR_NAME: deployment.local.authorName, DSH_SUPERAGENT_LOCAL_AUTHOR_EMAIL: deployment.local.authorEmail })
    const overridden = kind().environment!.values({ deployment, config: LocalConfigSchema.parse({}),
      trigger: localTrigger(request({ base: 'feature' }), config, 'operator') })
    expect(overridden.DSH_SUPERAGENT_LOCAL_BASE).toBe('feature')
  })
  it('reads the thread context through the injected reader and names the Trigger as its own message', async () => {
    const part = { messages: [{ id: 't1', from: 'operator', at: '2026-09-09T00:00:00Z', text: 'Please fix the button' }], body: {} }
    const readThread = vi.fn(async () => part)
    const localKind = createLocalKind(host(readThread))
    const trigger = localTrigger(request(), config, 'operator')
    expect(localKind.threadContext!.messageId(trigger)).toBe(trigger.id)
    await expect(localKind.threadContext!.read({} as never, trigger, 'thread', 'cursor-1', config)).resolves.toBe(part)
    expect(readThread).toHaveBeenCalledWith(threadKey(trigger.threads[0]!), 'thread', 'cursor-1')
  })
})

describe('the local Channel', () => {
  const message = { id: 'reply-1', channel: { source: SOURCE, thread: 'local:abc', address: { conversation: 'orchestrator-1', thread: 'local:abc' } },
    text: 'Done', kind: 'reply' as const }
  it('relays a reply to the main Session, where sent means queued', async () => {
    const relay = vi.fn()
    const channel = localChannel(relay)
    await expect(channel.send({} as never, message)).resolves.toBe('sent')
    expect(relay).toHaveBeenCalledWith('reply-1', 'Done')
  })
  it('links the local conversation without a URL', () => {
    expect(localLink()).toEqual({ url: '', label: { zh: '本地对话', en: 'Local conversation' } })
  })
})
