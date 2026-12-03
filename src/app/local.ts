/** Local requests: turns the main conversation's words into a local Trigger, delivers it, and by default accepts it as a ticket. */
import { UserError, followupOwners, reasonText, threadKey, type AssessmentOutcome, type Decision, type ReceiveResult, type Trigger } from '../core/index.ts'
import type { LocalDeployment } from '../deployment.ts'
import type { Store } from './store.ts'
import { ticketCard } from './cards.ts'
import { localRequestDigest, localThreadKey, localTrigger, type LocalRequest } from '../sources/local.ts'

/** The tool's input, after its schema filled defaults. */
export interface LocalRequestArgs {
  request: string
  thread?: string
  title?: string
  worktree_name?: string
  base?: string
  note?: string
  accept: boolean
}
/** What one request did, as the main Session reads it. */
export interface LocalRequestResult {
  trigger_id: string
  /** `local:<slug>` to carry to the next request that continues this thread. */
  thread: string
  state: 'accepted' | 'delivered' | 'queued' | 'duplicate' | 'refused'
  decision?: 'accept'
  ticket?: ReturnType<typeof ticketCard>
  reason: string
}
/** Application services one request needs; the Runtime binds them so this module stays a leaf. */
export interface LocalRequestsHost {
  readonly masterId: string
  /** The resolved local deployment; throws while setup has not completed. */
  deployment(): LocalDeployment
  configured(): boolean
  readonly store: Pick<Store, 'triggers' | 'tickets' | 'threads' | 'decisions'>
  /** Ingests the Trigger through the pass queue, as `Engine.receive` does. */
  receive(trigger: Trigger): ReceiveResult
  decide(triggerId: string, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Decision
  /** Runs an Engine command the main Session started, without notifying it of its own action. */
  quietly<T>(run: () => T): T
  /** Schedules the pass that carries out what a Decision queued. */
  requestPass(): void
}

const firstLine = (request: string): string => {
  const line = request.split('\n')[0]!.trim()
  return (line || request.trim()).slice(0, 200)
}
/** The thread's label: the request's first line, truncated; an empty first line falls back to the explicit title. */
const threadLabel = (request: string, title?: string): string =>
  request.split('\n')[0]!.trim().slice(0, 200) || (title ?? request.trim()).slice(0, 200)
/**
 * Records the operator's requests from the main Session. A request is delivered before it is accepted, so a retry is a
 * duplicate and a follow-up reaches the ticket that owns its thread; only a request no ticket owns is accepted here.
 */
export class LocalRequests {
  constructor(private readonly host: LocalRequestsHost) {}

  submit(args: LocalRequestArgs): LocalRequestResult {
    if (!this.host.configured()) throw new Error('Local mode is not configured yet; finish the deployment setup in the management panel first.')
    const deployment = this.host.deployment()
    const { local } = deployment
    const input: LocalRequest = { request: args.request, conversation: this.host.masterId,
      ...(args.thread ? { thread: args.thread } : {}), ...(args.note ? { note: args.note } : {}), ...(args.base ? { base: args.base } : {}) }
    const trigger = localTrigger(input, local, local.operator)
    const thread = localThreadKey(input)
    const key = threadKey(trigger.threads[0]!)
    const title = args.title || firstLine(args.request)
    const name = args.worktree_name || `ticket-${localRequestDigest(args.request)}`
    // The main Session hears its own request only through this tool's result, never as a follow-up relay to itself.
    const received = this.host.quietly(() => this.host.receive(trigger))
    if (received === 'filtered') throw new Error('The local Source filtered this request; check its Policy in the management panel')
    // A thread is named by the request's own first line, and only once: a follow-up must not rename the topic.
    // A thread row that exists without a label (an earlier run that failed before writing it) is filled in here.
    if (!this.host.store.threads.get(key)?.meta?.label) this.host.store.threads.describe(key, { label: threadLabel(args.request, args.title),
      facts: { conversation: { value: this.host.masterId }, base: { value: String(trigger.meta.base ?? local.base) } } })
    if (received === 'duplicate') return this.repeat(trigger, thread)
    const owners = followupOwners(trigger, this.host.store)
    if (owners.length) {
      const ticket = this.host.store.tickets.get(owners[0]!)
      return { trigger_id: trigger.id, thread, state: 'delivered', ...(ticket ? { ticket: ticketCard(ticket) } : {}),
        reason: `Delivered to ticket ${owners[0]}; its worker decides whether the message belongs there` }
    }
    if (!args.accept) return { trigger_id: trigger.id, thread, state: 'queued',
      reason: 'Recorded; it starts only when an Eval accepts it or a later orchestrator_route accepts it' }
    let decision: Decision
    try {
      decision = this.host.quietly(() => this.host.decide(trigger.id, { kind: 'accept', title, scope: title, reason: { code: 'explicitRouted' }, name,
        ...(args.note ? { note: args.note } : {}) }))
    } catch (error) {
      // The Trigger is already stored: answering with an admission problem must not invite a second delivery, which would only duplicate it.
      if (error instanceof UserError && error.code === 'notAdmissible' && error.values.reason === 'not_a_member') {
        return { trigger_id: trigger.id, thread, state: 'refused',
          reason: `Recorded trigger ${trigger.id} but not started: ${local.operator} is not in the allowed users of the local Source. `
            + 'Add them in the management panel; this call would only return the recorded request again, so do not send it again. '
            + 'Accept the recorded trigger with orchestrator_route instead.' }
      }
      throw error
    }
    this.host.requestPass()
    if (decision.kind !== 'accept' || !decision.ticketId) throw new Error(`Ticket was not created: ${reasonText(decision.reason)}`)
    const ticket = this.host.store.tickets.get(decision.ticketId)
    return { trigger_id: trigger.id, thread, state: 'accepted', decision: 'accept', ...(ticket ? { ticket: ticketCard(ticket) } : {}),
      reason: `Started ticket ${decision.ticketId}` }
  }

  /** The same request was already recorded: answer with what it became, creating nothing. */
  private repeat(trigger: Trigger, thread: string): LocalRequestResult {
    const owner = followupOwners(trigger, this.host.store)[0]
    const ticket = owner ? this.host.store.tickets.get(owner) : undefined
    const decisionId = this.host.store.triggers.disposition(trigger.id)?.decisionId
    const decision = decisionId ? this.host.store.decisions.get(decisionId) : undefined
    const decided = decision?.ticketId ? this.host.store.tickets.get(decision.ticketId) : undefined
    const shown = ticket ?? decided
    return { trigger_id: trigger.id, thread, state: 'duplicate', ...(decision?.kind === 'accept' ? { decision: 'accept' as const } : {}),
      ...(shown ? { ticket: ticketCard(shown) } : {}),
      reason: ticket ? `Already delivered to ticket ${ticket.id}; its worker decides whether the message belongs there`
        : decision ? `Already decided as ${decision.kind}${shown ? `: ticket ${shown.id}` : ''}` : 'The same request was recorded before; nothing new was created' }
  }
}
