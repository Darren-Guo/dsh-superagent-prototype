/** Tests the mode-dependent tool surface: the local request tool, the narrowed Eval read schema, and worker tools without GitHub. */
import { describe, expect, it, vi } from 'vitest'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import { readResource, resourceGrammar, resourcesOf } from '../src/app/resources.ts'
import type { Ticket } from '../src/core/index.ts'
import type { LocalRequests } from '../src/app/local.ts'

const ticket = { id: 't1', title: 'Ticket', decisionId: 'd1', mandate: { strength: 'explicit' }, channels: [], assignments: [], inputs: [],
  undelivered: [], createdAt: '2026-09-09T00:00:00Z', updatedAt: '2026-09-09T00:00:00Z', origin: { triggerId: 'x', triggerIds: ['x'] } } as unknown as Ticket
const local = { submit: vi.fn() } as unknown as Pick<LocalRequests, 'submit'>
/** Only what building the tool lists touches; the tools themselves are not executed here. */
const mainHost = (withLocal: boolean): MainToolsHost => ({ resources: { mode: withLocal ? 'local' : 'github' }, sessions: {}, settings: {},
  ...(withLocal ? { local } : {}) } as unknown as MainToolsHost)

describe('orchestrator_request registration', () => {
  it('is registered in local mode and absent otherwise', () => {
    const names = (withLocal: boolean) => mainTools(mainHost(withLocal), {} as never).map(tool => tool.name)
    expect(names(true)).toContain('orchestrator_request')
    expect(names(false)).not.toContain('orchestrator_request')
  })
  it('takes the operator\'s words, an optional thread, and an accept switch', () => {
    const tool = mainTools(mainHost(true), {} as never).find(item => item.name === 'orchestrator_request')!
    expect(tool.schema.safeParse({ request: 'Fix the button' })).toMatchObject({ success: true })
    expect(tool.schema.safeParse({ request: 'Fix the button', accept: false })).toMatchObject({ success: true })
    expect(tool.schema.safeParse({ request: 'Fix the button', thread: 'local:abc123' })).toMatchObject({ success: true })
    expect(tool.schema.safeParse({ request: 'Fix the button', thread: 'another-thread' }).success).toBe(false)
    expect(tool.schema.safeParse({ request: '' }).success).toBe(false)
  })
})

describe('orchestrator_eval_read by mode', () => {
  const readTool = (withLocal: boolean) => mainTools(mainHost(withLocal), {} as never).find(item => item.name === 'orchestrator_eval_read')!
  it('keeps file and directory in GitHub mode', () => {
    expect(readTool(false).schema.safeParse({ trigger_id: 't', resource: 'file', path: 'src/a.ts' }).success).toBe(true)
    expect(readTool(false).description).toContain('file or directory')
  })
  it('removes file and directory in local mode, both from the schema and from the description', () => {
    expect(readTool(true).schema.safeParse({ trigger_id: 't', resource: 'file', path: 'src/a.ts' }).success).toBe(false)
    expect(readTool(true).schema.safeParse({ trigger_id: 't', resource: 'directory', path: 'src' }).success).toBe(false)
    expect(readTool(true).schema.safeParse({ trigger_id: 't', resource: 'thread', cursor: 'next' }).success).toBe(true)
    expect(readTool(true).description).not.toContain('file')
  })
})

describe('resources by mode', () => {
  it('offers the GitHub originals in GitHub mode and not in local mode', () => {
    expect(resourceGrammar(false)).toContain('github/')
    expect(resourceGrammar(true, 'local')).not.toContain('github/')
    expect(resourcesOf('local').some(resource => resource.name.startsWith('github/'))).toBe(false)
    expect(resourcesOf('github').some(resource => resource.name.startsWith('github/'))).toBe(true)
    expect(resourcesOf('local').some(resource => resource.name === 'tickets')).toBe(true)
  })
  it('refuses a GitHub original read in local mode', async () => {
    await expect(readResource({ mode: 'local' } as never, 'github/acme/widgets', 0, undefined))
      .rejects.toThrow('no GitHub resources')
  })
})

const reportHost = (github?: unknown): ExecutorToolsHost => {
  const updated = { ...ticket, attention: undefined }
  return {
    engine: { report: vi.fn(() => updated) } as never,
    store: { tickets: { get: () => ticket }, atomic: <T>(work: () => T): T => work() } as never,
    sessions: { relay: vi.fn() } as never,
    resources: { mode: 'local' } as never,
    sendReplies: vi.fn(),
    ...(github ? { github } : {}),
  } as unknown as ExecutorToolsHost
}
describe('worker tools without a GitHub context', () => {
  it('builds without throwing and describes pr_number as ignored', () => {
    const tools = executorTools(reportHost(), ticket)
    const report = tools.find(item => item.name === 'orchestrator_report')!
    expect(report.description).not.toContain('GitHub account')
    expect(report.description).not.toContain('pull request')
    expect(report.schema.safeParse({ state: 'ready', summary: 'Done', pr_number: 7 })).toMatchObject({ success: true })
  })
  it('records a report whose pr_number is ignored', async () => {
    const host = reportHost()
    const report = executorTools(host, ticket).find(item => item.name === 'orchestrator_report')!
    await expect(report.execute({ state: 'ready', summary: 'Done', pr_number: 7 } as never, new AbortController().signal))
      .resolves.toMatchObject({ reported: true })
    expect(host.engine.report).toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'ready', summary: 'Done' }))
  })
})

/** The resource list the model sees: the schema description of `orchestrator_read`'s resource argument. */
const resourceList = (tool: { schema: unknown }): string =>
  ((tool.schema as { shape: { resource: { description?: string } } }).shape.resource.description) ?? ''

describe('the resource list the read tool shows', () => {
  it('omits GitHub originals in local mode, through the real tool wiring', () => {
    const main = (withLocal: boolean) => mainTools(mainHost(withLocal), {} as never).find(tool => tool.name === 'orchestrator_read')!
    expect(resourceList(main(true))).not.toContain('github/')
    expect(resourceList(main(false))).toContain('github/')
    // The worker tool reads through the same wiring with the ticket's own host resources.
    const worker = executorTools(reportHost(), ticket).find(tool => tool.name === 'orchestrator_read')!
    expect(resourceList(worker)).not.toContain('github/')
  })
  it('refuses a GitHub original through the read tool itself in local mode', async () => {
    const read = mainTools(mainHost(true), {} as never).find(tool => tool.name === 'orchestrator_read')!
    await expect(read.execute({ resource: 'github/acme/widgets', offset: 0 } as never, new AbortController().signal))
      .rejects.toThrow('no GitHub resources')
  })
})
