/** Built-in prompt text of local mode, loaded from the `*-local.md` files; the GitHub defaults in context.ts stay untouched. */
import { promptFile } from './skill-files.ts'

/** The local main Session's role prompt. */
export const localMasterPrompt = promptFile('orchestrator-local')
/** The local worker's role prompt. */
export const localWorkerPrompt = promptFile('worker-local')
/** Local behavior guides by part name: subscriptions, replies, dispatch and work. */
export const localGuides: Readonly<Record<string, string>> = Object.fromEntries(['subscriptions', 'replies', 'dispatch', 'work']
  .map(name => [name, promptFile(`${name}-local`)]))
/** The local admission policy: proactive candidates are assessed from the thread only, with no repository to read. */
export const localAdmissionPolicy = promptFile('admission-local')
/** The local handoff contract, by role: each file names only the tools that role has. */
export const localHandoffPolicy = (role: 'orchestrator' | 'worker'): string => promptFile(`handoff-local-${role}`)
/** Default text of the team-editable sections in local mode, which delivers to the local hub. */
export const localTeamDefaults = {
  communication: promptFile('team/communication-local'), scope: promptFile('team/scope-local'), delivery: promptFile('team/delivery-local'),
}
/** The remote-host CLI notes split out of cli.md, appended to the GitHub skill only. */
export const cliGithubNotes = promptFile('cli-github')
