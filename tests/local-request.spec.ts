/** Tests LocalRequests: the five outcomes of one request, idempotency, follow-ups, and the operator-facing refusal. */
import { describe, expect, it, vi } from 'vitest'
import { UserError, threadKey, type Decision, type Ticket, type Trigger, type TriggerDisposition } from '../src/core/index.ts'
import { LocalRequests, type LocalRequestsHost } from '../src/app/local.ts'
import { localThreadKey, localTrigger } from '../src/sources/local.ts'
import { testLocalDeployment } from './fixtures/deployment.ts'

const MASTER = 'orchestrator-1'
const ticket = (id: string): Ticket => ({ id, title: `Ticket ${id}`, decisionId: 'd1', mandate: { strength: 'explicit' } as never,
  channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '2026-09-09T00:00:00Z', updatedAt: '2026-09-09T00:00:00Z',
  origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] } })
const decision = (kind: Decision['kind'], ticketId?: string): Decision => ({ id: `d-${kind}`, evalId: 'e1', threadKey: 'local:x', triggerIds: [],
  policyVersion: 'v', at: '2026-09-09T00:00:00Z', kind, reason: [{ code: 'explicitRouted' }], strength: 'explicit', ...(ticketId ? { ticketId } : {}) })

/** A fake host whose Store keeps dispositions, tickets and decisions in maps; `receive` answers as the scenario set it. */
function harness(options: { receives?: ('stored' | 'duplicate' | string[])[]; outcomes?: ('accepted' | 'notAdmissible' | 'noTicket')[] } = {}) {
  const dispositions = new Map<string, TriggerDisposition>()
  const tickets = new Map<string, Ticket>()
  const decisions = new Map<string, Decision>()
  const threads = new Map<string, unknown>()
  const triggerIds: string[] = []
  const describe = vi.fn((key: string, patch: { label?: string }) => {
    const row = threads.get(key) as { meta: Record<string, unknown> } | undefined
    if (row && patch.label !== undefined) row.meta = { ...row.meta, label: patch.label }
  })
  const decide = vi.fn((_triggerId: string, _outcome: unknown): Decision => {
    const next = options.outcomes?.shift() ?? 'accepted'
    if (next === 'notAdmissible') throw new UserError('notAdmissible', { reason: 'not_a_member' })
    if (next === 'noTicket') return decision('ignore')
    tickets.set('t1', ticket('t1'))
    return decision('accept', 't1')
  })
  const host: LocalRequestsHost = {
    masterId: MASTER,
    configured: () => true,
    deployment: () => testLocalDeployment({ local: { ...testLocalDeployment().local, operator: 'operator', authorName: 'Local Bot', authorEmail: 'bot@local' } }),
    store: { triggers: { disposition: (id: string) => dispositions.get(id) }, tickets: { get: (id: string) => tickets.get(id) },
      threads: { describe, get: (key: string) => threads.get(key) } as never, decisions: { get: (id: string) => decisions.get(id) } } as never,
    receive: trigger => {
      triggerIds.push(trigger.id)
      const next = options.receives?.shift() ?? 'stored'
      if (next === 'duplicate') return 'duplicate'
      const thread = threadKey(trigger.threads[0]!)
      if (!threads.has(thread)) threads.set(thread, { key: thread, meta: {} })
      dispositions.set(trigger.id, { fanout: Array.isArray(next) ? next : [], at: trigger.at })
      return 'stored'
    },
    decide,
    quietly: run => run(),
    requestPass: vi.fn(),
  }
  return { host, local: new LocalRequests(host), dispositions, tickets, decisions, threads, describe, decide, triggerIds }
}
const args = (overrides: Record<string, unknown> = {}) => ({ request: 'Please fix the button', accept: true, ...overrides }) as never

describe('LocalRequests.submit', () => {
  it('delivers the request then accepts it as a ticket, with the same outcome orchestrator_route accepts', () => {
    const h = harness()
    const result = h.local.submit(args({ title: 'Fix the button', worktree_name: 'fix-button', note: 'A routing note' }))
    expect(result).toMatchObject({ state: 'accepted', decision: 'accept', thread: result.thread, ticket: { ticket_id: 't1' } })
    expect(result.thread).toBe(localThreadKey({ request: 'Please fix the button', conversation: MASTER }))
    expect(h.decide).toHaveBeenCalledWith(h.triggerIds[0], { kind: 'accept', title: 'Fix the button', scope: 'Fix the button',
      reason: { code: 'explicitRouted' }, name: 'fix-button', note: 'A routing note' })
    expect(h.host.requestPass).toHaveBeenCalled()
  })
  it('defaults the title to the first line and the worktree to the request digest', () => {
    const h = harness()
    h.local.submit(args({ request: 'First line\nsecond line' }))
    expect(h.decide).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ title: 'First line',
      name: expect.stringMatching(/^ticket-[0-9a-f]{8}$/) }))
  })
  it('records but does not start a request when accept is false', () => {
    const h = harness()
    expect(h.local.submit(args({ accept: false }))).toMatchObject({ state: 'queued' })
    expect(h.decide).not.toHaveBeenCalled()
  })
  it('returns a follow-up to the ticket that owns its thread instead of accepting it', () => {
    const h = harness({ receives: ['stored', ['t1']] })
    const first = h.local.submit(args())
    h.tickets.set('t1', ticket('t1'))
    const second = h.local.submit(args({ request: 'Also fix the colour', thread: first.thread }))
    expect(second.state).toBe('delivered')
    expect(second.reason).toContain('t1')
    expect(h.decide).toHaveBeenCalledTimes(1)
  })
  it('answers a retried request as a duplicate with what it became, creating nothing', () => {
    const h = harness({ receives: ['duplicate'] })
    const trigger = localTrigger({ request: 'Please fix the button', conversation: MASTER }, h.host.deployment().local, 'operator')
    h.dispositions.set(trigger.id, { fanout: ['t1'], at: '2026-09-09T00:00:00Z', decisionId: 'd-accept' })
    h.decisions.set('d-accept', decision('accept', 't1'))
    h.tickets.set('t1', ticket('t1'))
    expect(h.local.submit(args())).toMatchObject({ state: 'duplicate', decision: 'accept', ticket: { ticket_id: 't1' } })
    expect(h.decide).not.toHaveBeenCalled()
  })
  it('answers a retried follow-up with the ticket that owns it', () => {
    const h = harness({ receives: ['stored', ['t1'], 'duplicate'] })
    const first = h.local.submit(args())
    h.local.submit(args({ request: 'Also fix the colour', thread: first.thread }))
    const retried = h.local.submit(args({ request: 'Also fix the colour', thread: first.thread }))
    expect(retried).toMatchObject({ state: 'duplicate', ticket: { ticket_id: 't1' }, reason: expect.stringContaining('t1') })
    expect(h.decide).toHaveBeenCalledTimes(1)
  })
  it('names the thread by the request\'s first line, and only while it has no label', () => {
    const h = harness({ receives: ['stored', ['t1']] })
    const first = h.local.submit(args({ title: 'Ticket title' }))
    h.local.submit(args({ request: 'Also fix the colour', thread: first.thread }))
    expect(h.describe).toHaveBeenCalledTimes(1)
    expect(h.describe).toHaveBeenCalledWith(first.thread, expect.objectContaining({ label: 'Please fix the button' }))
  })
  it('falls back to the title when the request\'s first line is empty', () => {
    const h = harness()
    h.local.submit(args({ request: '\nSecond line', title: 'Given title' }))
    expect(h.describe).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ label: 'Given title' }))
  })
  it('fills a thread row that exists without a label', () => {
    const h = harness()
    const key = localThreadKey({ request: 'Please fix the button', conversation: MASTER })
    h.threads.set(key, { key, meta: {} })
    h.local.submit(args())
    expect(h.describe).toHaveBeenCalledWith(key, expect.objectContaining({ label: 'Please fix the button' }))
  })
  it('answers a duplicate recorded without a decision without inventing one', () => {
    const h = harness({ receives: ['duplicate'] })
    const trigger = localTrigger({ request: 'Please fix the button', conversation: MASTER }, h.host.deployment().local, 'operator')
    h.dispositions.set(trigger.id, { fanout: [], at: '2026-09-09T00:00:00Z' })
    expect(h.local.submit(args({ accept: false }))).toMatchObject({ state: 'duplicate', reason: expect.stringContaining('recorded before') })
  })
  it('answers a Gate refusal with the recorded Trigger and what to do instead of sending it again', () => {
    const h = harness({ outcomes: ['notAdmissible'] })
    const result = h.local.submit(args())
    expect(result).toMatchObject({ state: 'refused', thread: result.thread })
    // The Trigger is stored, so a retry would only duplicate it: the result carries its id and says not to resend the call.
    expect(h.triggerIds).toContain(result.trigger_id)
    expect(result.reason).toContain(result.trigger_id)
    expect(result.reason).toContain('operator')
    expect(result.reason).toContain('allowed users of the local Source')
    expect(result.reason).toContain('orchestrator_route')
    expect(result.reason).not.toMatch(/try again|retry/i)
  })
  it('reports a Decision that created no ticket as a failure to start', () => {
    const h = harness({ outcomes: ['noTicket'] })
    expect(() => h.local.submit(args())).toThrow('Ticket was not created')
  })
  it('refuses to queue a request while local setup is incomplete', () => {
    const h = harness()
    const local = new LocalRequests({ ...h.host, configured: () => false })
    expect(() => local.submit(args())).toThrow('not configured yet')
    expect(h.triggerIds).toEqual([])
  })
})
