/** The local Source kind: requests the operator makes in the main conversation, with their own thread, scope, Policy and worker environment. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { key, threadKey, type Trigger } from '../core/index.ts'
import { LocalConfigSchema, type LocalConfig, type LocalHub } from '../deployment.ts'
import type { ContextPart, ContextPartName, FieldSpec, Localized, SourceChannel, SourceKind, VariableSpec } from './kind.ts'
import { localChannel } from './local-channel.ts'

export const SOURCE = 'local'
/** A request the operator made, before it becomes a Trigger. `thread` continues an existing thread; the rest is the tool's input. */
export interface LocalRequest {
  /** The operator's words, as written. */
  request: string
  /** `local:<slug>` of an earlier request, to continue that thread. */
  thread?: string
  /** The main Session that made the request. */
  conversation: string
  note?: string
  base?: string
}
/** The short digest a request is keyed by; retries of the same words land on the same thread and Trigger. */
const digest = (value: string, length: number): string => createHash('sha256').update(value).digest('hex').slice(0, length)
/** Eight hex characters of a request, for a default worktree name such as `ticket-e3f19a2b`. */
export const localRequestDigest = (request: string): string => digest(request, 8)
/** The thread a request belongs to, `local:<slug>`; an input thread continues it, otherwise the conversation and request decide it. */
export function localThreadKey(input: LocalRequest): string {
  return `local:${localThreadSlug(input)}`
}
function localThreadSlug(input: LocalRequest): string {
  const continued = input.thread?.replace(/^local:/, '')
  return continued || digest(input.conversation + input.request, 8)
}
/**
 * Maps a request to its Trigger. `actor`, `human` and `addressed` are stamped by the host: the operator is the only sender,
 * and a request in the main conversation is a direct, explicit request to the agent.
 */
export function localTrigger(input: LocalRequest, config: LocalConfig | LocalHub, operator: string): Trigger {
  const slug = localThreadSlug(input)
  const thread = `local:${slug}`
  const base = input.base || config.base
  const at = new Date().toISOString()
  return {
    id: key('local', input.conversation, slug, digest(input.request + (input.note ?? '') + base, 16)),
    source: SOURCE,
    threads: [{ source: SOURCE, id: slug }],
    actor: { source: SOURCE, id: operator },
    human: true,
    addressed: 'direct',
    at,
    text: input.request,
    channel: { source: SOURCE, thread, address: { conversation: input.conversation, thread } },
    meta: { threadId: slug, conversation: input.conversation, base },
  }
}

/** Application capabilities the local kind cannot derive from its configuration alone. */
export interface LocalKindHost {
  /** Delivers a message to the main Session as a durable relay; `requestId` makes a retry idempotent. */
  relay(requestId: string, text: string): void
  /** One page of the Thread's triggers, oldest first; `next` is the cursor after the page. */
  readThread(thread: string, part: ContextPartName, cursor?: string): Promise<ContextPart>
}

const text = (zh: string, en: string): Localized => ({ zh, en })
const VARIABLES: readonly VariableSpec[] = [
  { key: 'DSH_SUPERAGENT_LOCAL_HUB', description: text('本地 hub 裸仓的绝对路径。', 'Absolute path of the local hub, a bare repository.') },
  { key: 'DSH_SUPERAGENT_LOCAL_UPSTREAM', description: text('上游远端地址，只供人手动推送；worker 不推它。', 'The upstream URL, for a person to push by hand; workers never push it.') },
  { key: 'DSH_SUPERAGENT_LOCAL_BASE', description: text('新工单分支的起点分支，默认取本地 hub 的配置。', 'The branch a ticket branch starts from; the hub configuration by default.') },
  { key: 'DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX', description: text('工单分支名前缀，分支名是它加工单短名。', 'The ticket branch prefix; the branch name is it plus the ticket short name.') },
  { key: 'DSH_SUPERAGENT_LOCAL_AUTHOR_NAME', description: text('worker 提交的作者名。', 'The author name worker commits use.') },
  { key: 'DSH_SUPERAGENT_LOCAL_AUTHOR_EMAIL', description: text('worker 提交的作者邮箱。', 'The author email worker commits use.') },
]
const FIELDS: FieldSpec[] = [
  { key: 'hub', type: 'text', label: text('本地 hub', 'Local hub'),
    hint: text('裸仓的绝对路径，例如 /work/project.git。插件只读它，不创建也不清理。', 'Absolute path of the bare hub, such as /work/project.git. The plugin only reads it; it never creates or cleans it.') },
  { key: 'upstream', type: 'text', label: text('上游远端', 'Upstream'),
    hint: text('人 review 后手动推送的上游地址；插件不写它，worker 也不推。', 'The upstream a person pushes to after review; the plugin never writes it and workers never push to it.') },
  { key: 'base', type: 'text', label: text('起点分支', 'Base branch'),
    hint: text('本地 hub 里新工单的起点分支，默认 main。', 'The branch new tickets start from in the local hub; main by default.') },
  { key: 'branchPrefix', type: 'text', pattern: '[A-Za-z0-9._/-]+', label: text('分支前缀', 'Branch prefix'),
    hint: text('工单分支的前缀，默认 ticket/；分支名是它加工单短名。', 'The ticket branch prefix, ticket/ by default; a branch name is it plus the ticket short name.') },
  { key: 'operator', type: 'text', label: text('操作者', 'Operator'),
    hint: text('写进请求发起人的本机用户名；空则用操作系统用户名。', 'The local user name stamped as the sender; the OS user name when empty.') },
  { key: 'authorName', type: 'text', label: text('提交作者名', 'Author name'),
    hint: text('worker 提交的作者名；空则用操作者。', 'The author name worker commits use; the operator when empty.') },
  { key: 'authorEmail', type: 'text', label: text('提交作者邮箱', 'Author email'),
    hint: text('worker 提交的作者邮箱；空则 <操作者>@localhost。', 'The author email worker commits use; <operator>@localhost when empty.') },
]
// Resolved values shown beside the form: the hub path, the base with its short commit, the operator and the upstream state.
const FACT_FIELDS: FieldSpec[] = [
  { key: 'localHub', type: 'fact', label: text('hub 路径', 'Hub path') },
  { key: 'localBase', type: 'fact', label: text('起点分支与短 sha', 'Base and short sha') },
  { key: 'localOperator', type: 'fact', label: text('操作者', 'Operator') },
  { key: 'localUpstream', type: 'fact', label: text('上游', 'Upstream') },
]
const LocalPolicySchema = z.object({
  allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict())
    .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate users').default([]),
}).strict()

const localChannelFor = (host: LocalKindHost): SourceChannel<LocalConfig> => localChannel(host.relay)

/**
 * Builds the local Source kind. The Runtime registers it in local mode only; it is not a Cordis plugin because its Channel
 * and thread reader need the application's Session and Store, which a Source plugin cannot reach.
 */
export function createLocalKind(host: LocalKindHost): SourceKind<LocalConfig> {
  return {
    kind: SOURCE,
    title: text('本地', 'Local'),
    description: text('操作者在主会话里直接提出的请求；本地 hub 是唯一的交付物。',
      'Requests the operator makes in the main conversation; the local hub is the only delivery.'),
    schema: LocalConfigSchema,
    fields: [...FIELDS, ...FACT_FIELDS],
    // The four values the panel shows once setup resolved them; nothing is promised before that.
    facts: (deployment): Record<string, Localized | string> => {
      if (deployment?.mode !== 'local' || !deployment.local) return {}
      const { local } = deployment
      return { localHub: local.hub, localBase: `${local.base} @ ${local.baseSha.slice(0, 7)}`, localOperator: local.operator,
        localUpstream: local.upstream || { zh: '未填', en: 'not set' } }
    },
    health: [],
    scope: () => ({ listened: true, observed: false }),
    channel: localChannelFor(host),
    policy: {
      schema: LocalPolicySchema,
      fields: [{ key: 'allowed', type: 'rows', label: text('能发起工作的本机用户', 'Local users who may originate work'),
        hint: text('只有名单里的本机用户能发起工单；请求由主会话代操作者发出，允许名单仍由宿主判定。',
          'Only a listed local user may originate tickets; the main conversation records the request and the host still decides the list.'),
        columns: [{ key: 'id', type: 'text', label: text('用户名', 'User name') },
          { key: 'name', type: 'text', label: text('备注', 'Label'), optional: true }] }],
      explicit: text('操作者本人在主会话里直接提出。', 'The operator asks in the main conversation.'),
      unnamed: { person: text('本机用户', 'Local user'), bot: text('本机进程', 'Local process') },
    },
    environment: {
      variables: VARIABLES,
      values: ({ deployment, trigger }): Record<string, string> => {
        if (deployment.mode !== 'local' || !deployment.local) return {}
        const local = deployment.local
        const overridden = typeof trigger?.meta.base === 'string' && trigger.meta.base ? trigger.meta.base : local.base
        return { DSH_SUPERAGENT_LOCAL_HUB: local.hub, DSH_SUPERAGENT_LOCAL_UPSTREAM: local.upstream, DSH_SUPERAGENT_LOCAL_BASE: overridden,
          DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX: local.branchPrefix, DSH_SUPERAGENT_LOCAL_AUTHOR_NAME: local.authorName,
          DSH_SUPERAGENT_LOCAL_AUTHOR_EMAIL: local.authorEmail }
      },
    },
    threadContext: {
      messageId: trigger => trigger.id,
      read: async (_commands, trigger, part, cursor) => host.readThread(threadKey(trigger.threads[0]!), part, cursor),
    },
  }
}
