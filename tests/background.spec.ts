/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { errorDetail, killJobs, stopBackground, stopSubagents, subagentsProblem, untilQuiet } from '../src/executor/background.ts'
import { jobRegistry } from './fixtures/host.ts'

/**
 * A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. The fake
 * subagent service has DSH's real shape: `waitForTreeWork`, `listDescendants` and `interrupt`. With `childLive: false` the
 * catalog still lists it but its Agent has ended, as after a subagent finished between the list and the release.
 */
function setup(waitForTreeWork: (agent: Agent) => Promise<boolean>, interrupt: (id: string, authority: { kind: 'user' }) => void = () => {},
  childLive = true) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const subagents = { waitForTreeWork: vi.fn(waitForTreeWork), listDescendants: vi.fn(async () => [{ id: 'child-1' }]),
    interrupt: vi.fn(interrupt) }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: (id: string) => childLive || id !== 'child-1' ? agent : undefined } } as unknown as Context
  return { ctx, agent, jobs, subagents }
}

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForTreeWork).toHaveBeenCalledTimes(1)
})

it('interrupts the live subagents, gives up after 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(subagents.interrupt).toHaveBeenCalledWith('child-1', { kind: 'user' })
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('treats a subagent that ended before the release as stopped, without interrupting it', async () => {
  const { ctx, agent, subagents } = setup(async () => false, () => {}, false)
  await expect(stopSubagents(ctx, agent)).resolves.toBeUndefined()
  expect(subagents.interrupt).not.toHaveBeenCalled()
})

it('keeps the inner cause of a subagent release failure readable', async () => {
  const { ctx, agent, subagents } = setup(async () => { throw new Error('ACTIVATION_TEARDOWN_FAILED') })
  const error = await stopBackground(ctx, 'worker-t1', 'ticket ended').catch((failure: unknown) => failure)
  expect(error).toBeInstanceOf(AggregateError)
  expect(errorDetail(error)).toContain('ACTIVATION_TEARDOWN_FAILED')
  expect(subagents.interrupt).toHaveBeenCalledWith('child-1', { kind: 'user' })
})

it('treats a job that ended between the list and the kill as stopped', async () => {
  const { ctx, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  jobs.service.kill.mockImplementationOnce(() => { jobs.end(id); throw new Error('job is no longer running') })
  await expect(killJobs(ctx, 'worker-t1', 'ticket ended')).resolves.toBeUndefined()
})

it('reports a kill failure that leaves its job running, with the cause readable', async () => {
  const { ctx, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  jobs.service.kill.mockImplementationOnce(() => { throw new Error('No such process') })
  const stopping = killJobs(ctx, 'worker-t1', 'ticket ended').catch((failure: unknown) => failure)
  // The failure is recorded synchronously; ending the job releases the collecting wait the kill could not end.
  jobs.end(id)
  const error = await stopping
  expect(error).toBeInstanceOf(AggregateError)
  expect(errorDetail(error)).toContain('No such process')
  expect(errorDetail(error)).toContain('Killing the shell jobs of worker-t1 failed')
})

it('bounds a subagent catalog read with the stop timeout and passes it a signal', async () => {
  const { ctx, agent, subagents } = setup(async () => false)
  let seen: AbortSignal | undefined
  subagents.listDescendants.mockImplementation(((_id: string, signal?: AbortSignal) => {
    seen = signal
    return new Promise(() => {})
  }) as never)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stopping = stopSubagents(ctx, agent).then(() => undefined, (failure: unknown) => failure)
    await vi.advanceTimersByTimeAsync(10_000)
    // The stop itself still ran, and the abandoned listing is reported as a failure, not a success.
    const error = await stopping
    expect(errorDetail(error)).toContain('timed out')
    expect(errors.mock.calls.some(call => String(call[0]).includes('did not return within'))).toBe(true)
    errors.mockRestore()
  } finally { vi.useRealTimers() }
  expect(seen).toBeInstanceOf(AbortSignal)
  expect(seen!.aborted).toBe(true)
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('reports the subagent methods an older DSH service lacks', () => {
  const old = { listDescendants: () => [] }
  const ctx = { get: (name: string) => name === 'subagents' ? old : undefined } as unknown as Context
  expect(subagentsProblem(ctx)).toContain('waitForTreeWork')
  expect(subagentsProblem(ctx)).toContain('interrupt')
  const complete = setup(async () => false)
  expect(subagentsProblem(complete.ctx)).toBeUndefined()
  const none = { get: () => undefined } as unknown as Context
  expect(subagentsProblem(none)).toBeUndefined()
})
