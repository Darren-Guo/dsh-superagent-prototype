import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { AgentModel, agentEvents, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  // 0.3's SystemPrompt registers its committed-sections projection on activation; this test never assembles for a Session.
  ctx.reflect.provide('sessionProjections', { register: async () => ({ stateOf: () => ({ sections: [], complete: false, needsRebuild: false }), dispose() {} }) })
  await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  // Only the event log matters here: append a selection, then read the events back as DSH's own Session does.
  const events: { type: string, seq: number, time: number, data: unknown }[] = []
  // 0.3 exports Session as a type only; a concrete instance needs dsh-session-store, which this fixture does not
  // depend on. The event log is the whole of Session this test exercises, so the cast is deliberate and narrow.
  const session = {
    id: SessionId('role-model'),
    header: { id: SessionId('role-model') },
    append(type: string, data: unknown) { events.push({ type, seq: events.length, time: Date.now(), data }) },
    snapshotEvents: () => events,
    requestHeader: () => events.findLast(event => event.type === 'request/header')?.data as { config: ModelSelection } | undefined,
  } as unknown as Agent['session']
  const agent = { ctx, session } as Agent
  // DSH's AgentModel-owned projection: a recorded request header is the last used choice, a selection waits as the next one.
  const state: { lastUsed: ModelSelection | null; pending: ModelSelection | null } = { lastUsed: null, pending: null }
  const model = new AgentModel(() => state, session, { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') })
  // DSH's loop captures the AgentModel choice when a step starts; the request baseline is that captured selection.
  const start = () => model.current()
  const request = (captured: Readonly<ModelSelection> | undefined = start()) =>
    agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal },
      async () => captured ?? { provider: 'seed', model: 'seed' })
  const record = (kind: 'header' | 'selection', selection: ModelSelection) => {
    if (kind === 'header') {
      session.append('request/header', { header: { config: selection }, reason: 'initial' }); state.lastUsed = selection
    } else {
      session.append('model/selection', selection); state.pending = selection
    }
    ctx.emit('session/event', session, session.snapshotEvents().at(-1)!)
  }
  return { ctx, agent, model, start, request, record, resolve, flush }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  const selected = { provider: 'worker-provider', model: 'worker-model' }
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  await ctx.systemPrompt.assemble()
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject(selected)
  expect(await request()).toEqual(selected)
  expect(flush).toHaveBeenCalledOnce()
  // Once a request header or a selection is recorded, the listener stops overriding later steps.
  record('header', selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('keeps an in-flight step on the role model while the next step takes a later manual selection', async () => {
  const { ctx, agent, start, request, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const inFlight = start()
  expect(await request(inFlight)).toEqual({ provider: 'worker', model: 'one' })
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  record('selection', manual)
  // The next step starts after the manual selection and takes it.
  expect(start()).toEqual(manual)
  expect(await request(start())).toEqual(manual)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'] as const)('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
