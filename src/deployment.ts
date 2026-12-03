/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { hubGit } from './infra/local-git.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  mode: s.union(['github', 'local']).default('github')
    .description('Which deployment checks and Sources this installation runs: github (default) or local.'),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
/** Local hub configuration: the bare repository, the base branch and the identity a worker commits as. */
export const LocalConfigSchema = z.object({
  hub: z.string().trim().default(''),
  upstream: z.string().trim().default(''),
  base: z.string().trim().default('main'),
  branchPrefix: z.string().trim().regex(/^[A-Za-z0-9._/-]+$/).default('ticket/'),
  operator: z.string().trim().default(''),
  authorName: z.string().trim().default(''),
  authorEmail: z.string().trim().default(''),
}).strict()
export type LocalConfig = z.infer<typeof LocalConfigSchema>
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  github: Object.keys(GithubAccountsSchema.shape), local: Object.keys(LocalConfigSchema.shape), feishu: Object.keys(FeishuBotSchema.shape),
}

export type DeploymentMode = 'github' | 'local'
export interface GithubAccount { cli: string; login: string; noreply: string }
/** The local hub as resolved at setup: paths and the identity workers commit as, plus the base commit read at setup time. */
export interface LocalHub {
  hub: string; upstream: string; base: string; branchPrefix: string
  operator: string; authorName: string; authorEmail: string
  /** Commit of `base` in the hub, read by `resolveLocal` from `LocalGit.inspect()`. */
  baseSha: string
}
/**
 * The resolved deployment. A field is present only for the mode that resolves it: `repository` and `github` for GitHub,
 * `local` for a local hub. GitHub-only code calls `githubDeployment()` once instead of asserting at every read.
 */
export interface Deployment extends Machine {
  mode: DeploymentMode
  feishu?: FeishuBot
  repository?: string
  github?: GithubAccount
  local?: LocalHub
}
export type GithubDeployment = Deployment & { mode: 'github'; repository: string; github: GithubAccount }
export type LocalDeployment = Deployment & { mode: 'local'; local: LocalHub }
/** The entry of GitHub-only code: refuses a local deployment or missing fields with one message, once, at the call site. */
export function githubDeployment(deployment: Deployment): GithubDeployment {
  if (deployment.mode !== 'github' || deployment.repository === undefined || deployment.github === undefined) {
    throw new Error(`This operation requires a GitHub deployment; this installation runs in ${deployment.mode} mode`)
  }
  return deployment as GithubDeployment
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verifies the agent's GitHub CLI identity and push access to the configured repository. */
async function resolveGithub(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<GithubDeployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { ...machine, mode: 'github', repository, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` } }
}
/** GitHub entry with the signature existing callers and `tests/deployment.spec.ts` use; the body moved to `resolveGithub`. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<GithubDeployment> {
  return resolveGithub(machine, github, probe, path)
}

/** The OS user name, or an empty string when the host reports none. */
function osUser(): string {
  try { return userInfo().username } catch { return '' }
}
/**
 * Resolves a local hub: its paths, the operator, and the commit identity workers will use.
 * Each failing check becomes a Setup problem with place `local`; the hub itself is only read, never created.
 */
export async function resolveLocal(machine: Machine, local: unknown, probe: Probe, _path?: string): Promise<LocalDeployment> {
  const config = LocalConfigSchema.parse(local ?? {})
  const { hub } = config
  if (!hub) throw new SetupError('localHubUnset')
  if (!isAbsolute(hub)) throw new SetupError('localHubNotAbsolute', { hub })
  try { if (!statSync(hub).isDirectory()) throw new Error('not a directory') } catch { throw new SetupError('localHubUnreadable', { hub }) }
  // The deployment probe runs in `stateDir`; the hub is named with `--git-dir`, so a `cwd` of the hub itself never leaks into the worker's environment.
  const git = hubGit({ hub, base: config.base, branchPrefix: config.branchPrefix }, argv => probe(argv))
  const { bare, baseSha } = await git.inspect()
  if (!bare) throw new SetupError('localHubNotBare', { hub })
  if (!baseSha) throw new SetupError('localBaseMissing', { base: config.base })
  const operator = config.operator || osUser()
  if (!operator) throw new SetupError('localOperatorUnset')
  const authorName = config.authorName || operator
  const authorEmail = config.authorEmail || `${operator}@localhost`
  // A line break would split the written `[user]` section into a broken key, and `]` and NUL cannot be carried in a value.
  const unsafe = (value: string): boolean => /[\0\r\n\]]/.test(value)
  if (unsafe(authorName)) throw new SetupError('localAuthorInvalid', { email: authorName })
  if (unsafe(authorEmail)) throw new SetupError('localAuthorInvalid', { email: authorEmail })
  if (!authorEmail.includes('@') || /\s/.test(authorEmail)) throw new SetupError('localAuthorInvalid', { email: authorEmail })
  return { ...machine, mode: 'local', local: {
    hub, upstream: config.upstream, base: config.base, branchPrefix: config.branchPrefix, operator, authorName, authorEmail, baseSha } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
