/**
 * A worker's background work in DSH: the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`). They
 * keep the worker busy after its turn ended, and they stop with its Assignment. A profile without either service has none.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRuntime } from '@deepseek-ai/dsh-subagent'

/** What the Executor uses of DSH's job registry: the jobs a Session can see, their events, a wait for one and a kill. */
interface Jobs {
  list(caller: string): readonly { id: string; owner?: string; status: string; label?: string }[]
  wait(id: string, timeoutMs: number, caller: string, signal?: AbortSignal): Promise<{ status: string }>
  kill(id: string, caller: string, reason?: string): 'requested' | 'already-finished'
  readonly events: { subscribe(filter: { owner: string }, listener: (event: { type: string }) => void): () => void }
}
/** What the Executor uses of DSH's subagents, bound to the real service type so a rename breaks the build. */
type Subagents = Pick<SubagentRuntime, 'waitForTreeWork' | 'listDescendants' | 'interrupt'>
/** How long a stop waits for a killed job to end, collecting its end so the worker is not woken to hear of it. */
const KILL_WAIT_MS = 10_000
/** How long a release of subagents may take; it can hold up a shutdown, so DSH's own callers bound it too. */
const DRAIN_LIMIT_MS = 10_000
/** How long one wait that collects a job's end runs; one that ends with the job running is followed by the next. */
const COLLECT_WAIT_MS = 10 * 60_000

/** The DSH subagent service methods dsh-superagent needs; a host with an older DSH has some of them missing. */
const SUBAGENT_METHODS = ['waitForTreeWork', 'listDescendants', 'interrupt'] as const
/** A host whose DSH subagent service is too old or too different; the health problem names the missing methods. */
export class UnsupportedDshError extends Error {}
const registry = (ctx: Context): Jobs | undefined => ctx.get('jobs') as Jobs | undefined
/**
 * The subagent service, or undefined without one. A service missing methods dsh-superagent needs raises a readable error
 * instead of a TypeError at the first stop.
 */
const subagentsOf = (ctx: Context): Subagents | undefined => {
  const service = ctx.get('subagents') as Record<string, unknown> | undefined
  if (!service) return undefined
  const missing = SUBAGENT_METHODS.filter(name => typeof service[name] !== 'function')
  if (missing.length) throw new UnsupportedDshError(`The DSH subagents service lacks ${missing.join(', ')}; dsh-superagent needs DSH 0.2.2-rc.5 or later.`)
  return service as unknown as Subagents
}
/** What the subagent service is missing, for a startup health problem; undefined when it is present and complete. */
export function subagentsProblem(ctx: Context): string | undefined {
  try { subagentsOf(ctx); return undefined } catch (error) { return errorDetail(error) }
}
/** Whether an error is the unsupported-DSH error, directly or inside an AggregateError or cause chain. */
export function isUnsupportedDsh(error: unknown, depth = 0): boolean {
  if (error instanceof UnsupportedDshError) return true
  if (depth > 3) return false
  if (error instanceof AggregateError) return error.errors.some(item => isUnsupportedDsh(item, depth + 1))
  const cause = (error as { cause?: unknown } | undefined)?.cause
  return cause !== undefined && isUnsupportedDsh(cause, depth + 1)
}
const running = (status: string) => status === 'running' || status === 'stopping'
/** The jobs the Session owns that run, but those in `except`, such as the ones left to a person. */
const owned = (jobs: Jobs, sessionId: string, except?: ReadonlySet<string>) =>
  jobs.list(sessionId).filter(job => job.owner === sessionId && running(job.status) && !except?.has(job.id))
/** `work`, or false once `signal` aborts or `ms` pass first. */
export function until<T>(work: Promise<T>, signal?: AbortSignal, ms?: number): Promise<T | false> {
  if (signal?.aborted) return Promise.resolve(false)
  let stop!: () => void
  const stopped = new Promise<false>(resolve => { stop = () => { resolve(false) } })
  signal?.addEventListener('abort', stop, { once: true })
  const timer = ms === undefined ? undefined : setTimeout(stop, ms)
  timer?.unref?.()
  return Promise.race([work, stopped]).finally(() => { signal?.removeEventListener('abort', stop); clearTimeout(timer) })
}
/** One readable line for an error, keeping the inner errors of an AggregateError and the cause chain (DSH's services throw both). */
export function errorDetail(error: unknown, depth = 0): string {
  if (depth > 3) return String(error)
  if (error instanceof AggregateError) {
    const inner = error.errors.map(item => errorDetail(item, depth + 1)).filter(Boolean)
    return `${error.name}: ${error.message}${inner.length ? ` [${inner.join('; ')}]` : ''}`
  }
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause
    return `${error.name}: ${error.message}${cause === undefined ? '' : ` (caused by ${errorDetail(cause, depth + 1)})`}`
  }
  return `Error: ${String(error)}`
}

/** The workers whose turn a stop of their subagents cancelled, whose next idle ends that turn rather than one of their own. */
export const cancelled = new WeakSet<Agent>()
/** The pending join of each worker's subagents, which DSH cannot cancel, so a later look joins the same one. */
const joins = new WeakMap<Agent, Promise<boolean>>()
function childrenEnd(subagents: Subagents, agent: Agent): Promise<boolean> {
  let join = joins.get(agent)
  if (!join) {
    join = subagents.waitForTreeWork(agent).finally(() => { joins.delete(agent) })
    joins.set(agent, join)
  }
  return join
}

/** A job by its id and the first line of its label. */
const named = (job: { id: string; label?: string }) => { const line = job.label?.split('\n')[0]?.trim(); return line ? `${job.id} (${line})` : job.id }
/** The shell jobs the Session owns that still run, but those in `except`, with their names. */
export const runningJobs = (ctx: Context, sessionId: string, except?: ReadonlySet<string>): { id: string; name: string }[] => {
  const jobs = registry(ctx)
  return jobs ? owned(jobs, sessionId, except).map(job => ({ id: job.id, name: named(job) })) : []
}

/**
 * Wait until no shell job the Session owns runs; false at once when none ran, or when `signal` aborts first. The wait is
 * no waiter on any job, so each job's end still reaches the worker.
 */
function jobsEnd(ctx: Context, sessionId: string, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  const jobs = registry(ctx)
  if (!jobs || !owned(jobs, sessionId, except).length) return Promise.resolve(false)
  return new Promise(resolve => {
    let settled = false
    const done = (value: boolean) => {
      if (settled) return
      settled = true; unsubscribe(); signal.removeEventListener('abort', aborted); resolve(value)
    }
    const aborted = () => { done(false) }
    // Only an end can leave no job running; a job's output does not.
    const unsubscribe = jobs.events.subscribe({ owner: sessionId }, event => {
      if ((event.type === 'settled' || event.type === 'removed') && !owned(jobs, sessionId, except).length) done(true)
    })
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
  })
}

/**
 * Wait until nothing runs for a worker that went idle: its shell jobs, but those in `except`, and its subagents. A job's or a
 * subagent's end wakes the worker with its result, which ends this look: the turn it starts ends with an idle of its own,
 * which looks afresh.
 * @returns true once all of it ended with the worker idle; false when the worker runs again, or when `signal` aborts first,
 * as when the host stops or the look's time is up.
 */
export async function untilQuiet(ctx: Context, agent: Agent, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  for (;;) {
    const subagents = subagentsOf(ctx)
    const children = subagents ? await until(childrenEnd(subagents, agent), signal) : false
    const jobs = await jobsEnd(ctx, agent.id, signal, except)
    if (signal.aborted || agent.status !== 'idle') return false
    if (!children && !jobs) return true
  }
}

/**
 * Kill the shell jobs the Session owns, but those in `except`, collecting each end so the worker is not woken to hear of it.
 * One failure stops none other.
 */
export async function killJobs(ctx: Context, sessionId: string, reason: string, except?: ReadonlySet<string>): Promise<void> {
  const jobs = registry(ctx)
  const live = jobs ? owned(jobs, sessionId, except) : []
  const failures: unknown[] = []
  // The waits start before the kills, so each end counts as collected.
  const collected = live.map(job => jobs!.wait(job.id, KILL_WAIT_MS, sessionId).catch(() => undefined))
  for (const job of live) try { jobs!.kill(job.id, sessionId, reason) } catch (error) {
    // A removed job's kill rejects; finished work that DSH reports as already-finished never reaches here.
    if (owned(jobs!, sessionId, except).some(item => item.id === job.id)) failures.push(error)
  }
  await Promise.all(collected)
  if (failures.length) throw new AggregateError(failures, `Killing the shell jobs of ${sessionId} failed`)
}

/**
 * Collect the end of a shell job the Session owns, so it wakes no one, until `signal` aborts.
 * @returns the job's name and status once it ended; undefined when `signal` aborted first.
 */
export async function collectJob(ctx: Context, sessionId: string, job: { id: string; name: string }, signal: AbortSignal):
  Promise<{ name: string; status: string } | undefined> {
  const jobs = registry(ctx)
  while (jobs && !signal.aborted) {
    const view = await jobs.wait(job.id, COLLECT_WAIT_MS, sessionId, signal).catch(() => undefined)
    if (!view) return undefined
    if (!running(view.status)) return { name: job.name, status: view.status }
  }
  return undefined
}

/**
 * Release the worker's live subagents, for a bounded time. DSH delivers each one's end to the worker before the release
 * returns, which wakes it, so the worker's turn is cancelled after, keeping its inbox when `keepInbox`, and the stop ends
 * with that turn. Its Session still admits subagents.
 */
export async function stopSubagents(ctx: Context, agent: Agent, keepInbox = false,
  reason = 'worker background work stopped'): Promise<void> {
  const subagents = subagentsOf(ctx)
  if (!subagents) return
  // The catalog lists the whole subtree; one that ended has no live Agent and is already treated as a success.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DRAIN_LIMIT_MS)
  timer.unref?.()
  let listed: readonly { id: string }[] = []
  let timedOut = false
  try {
    const reading = subagents.listDescendants(agent.id as SessionId, controller.signal).catch(error => {
      if (controller.signal.aborted) return [] as readonly { id: string }[]
      throw error
    })
    const page = await until(reading, undefined, DRAIN_LIMIT_MS)
    // A listing that outlives the stop bounds still stops what the worker and its known descendants run: the timeout
    // does not skip the stop, only the descendants the listing did not return. The partial stop is reported below.
    if (page === false) {
      timedOut = true
      console.error(`[dsh-superagent] the subagent catalog of ${agent.id} did not return within ${DRAIN_LIMIT_MS} ms; stopping the worker turn and the known descendants only`)
    } else listed = page
  } finally { clearTimeout(timer); controller.abort() }
  const live = listed.filter(child => ctx.agents.get(child.id as SessionId))
  if (!live.length && !timedOut) return
  try {
    // Interrupt each live subagent's turn; this stops its turn without closing the worker's Session to later subagents.
    for (const child of live) subagents.interrupt(child.id as SessionId, { kind: 'user' })
    // Interrupting leaves the child's own shell jobs running: kill them by the child Session id, then wait for the tree.
    const failures: unknown[] = []
    for (const child of live) await killJobs(ctx, child.id, reason).catch((error: unknown) => { failures.push(error) })
    await until(subagents.waitForTreeWork(agent), undefined, DRAIN_LIMIT_MS)
    if (timedOut) failures.push(new Error(`The subagent catalog read for ${agent.id} timed out; descendants not listed may still run`))
    if (failures.length) throw new AggregateError(failures, `Stopping the shell jobs of the subagents of ${agent.id} failed`)
  }
  finally {
    if (agent.status !== 'idle') cancelled.add(agent)
    agent.cancel({ kind: 'user' }, { keepInbox })
    await until(agent.whenIdle(), undefined, DRAIN_LIMIT_MS)
  }
}

/**
 * Stop what a worker runs in the background once its Assignment ends: kill its shell jobs and release its subagents (see
 * `stopSubagents`). A Session not loaded has no subagent at work. One failure stops nothing else.
 */
export async function stopBackground(ctx: Context, sessionId: string, reason: string, keepInbox = false): Promise<void> {
  const failures: unknown[] = []
  await killJobs(ctx, sessionId, reason).catch((error: unknown) => { failures.push(error) })
  const agent = ctx.agents.get(sessionId as SessionId)
  if (agent) await stopSubagents(ctx, agent, keepInbox, reason).catch((error: unknown) => { failures.push(error) })
  if (failures.length) throw new AggregateError(failures, `Stopping the background work of ${sessionId} failed`)
}
