/** Tests the local prompt set: cold-start defaults, per-mode parts and skills, and byte-identical GitHub output. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Prompts, builtInParts, composePrompt, defaultPrompts, environmentSection, policySection, promptParts } from '../src/app/prompts.ts'
import { bundledSkills, promptFile } from '../src/app/skill-files.ts'
import { sourceSkills } from '../src/app/context.ts'
import { localTeamDefaults } from '../src/app/context-local.ts'
import { skillRegistration } from '../src/app/sessions.ts'
import type { Variable } from '../src/app/execution-environment.ts'

// The words local mode must not teach: a remote account, review requests, its CLI, or landing upstream.
const BANNED = /github|pull request|\bPRs?\b|\bgh \b|merge/i
const variables = (): Variable[] => [{ key: 'DSH_SUPERAGENT_LOCAL_HUB', value: '/srv/project.git', description: { zh: 'hub', en: 'The hub' }, owner: 'local' }]

function withStore<T>(body: (store: Store) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'local-prompts-'))
  const store = new Store(join(dir, 'db'))
  try { return body(store) } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}
// The input the checked-in GitHub compose snapshot was rendered with at the baseline commit.
const baselineVariables = (): Variable[] => [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', value: 'acme/widgets',
  description: { zh: '仓库', en: 'The repository' }, owner: 'github' }]
const baselineSnapshot = (): { orchestrator: string; worker: string } =>
  JSON.parse(readFileSync(new URL('./fixtures/github-compose.json', import.meta.url), 'utf8')) as { orchestrator: string; worker: string }
const local = (store: Store, feishu = false) => new Prompts(store, () => 100000, variables, () => feishu, () => 'local')
const github = (store: Store, feishu = false) => new Prompts(store, () => 100000, baselineVariables, () => feishu, () => 'github')

it('cold-starts local mode on the local team text and composes both roles without remote words', () => {
  withStore(store => {
    const prompts = local(store)
    const current = prompts.current()
    expect(current.revision).toBe(0)
    expect(current.config).toEqual({ ...localTeamDefaults, skills: {} })
    const orchestrator = prompts.compose(current.config, 'orchestrator')
    const worker = prompts.compose(current.config, 'worker')
    expect(orchestrator).toContain(promptFile('orchestrator-local'))
    expect(worker).toContain(promptFile('worker-local'))
    expect(orchestrator).toContain(promptFile('dispatch-local'))
    expect(orchestrator).toContain(promptFile('admission-local'))
    expect(worker).toContain(promptFile('work-local'))
    expect(orchestrator).toContain(promptFile('team/communication-local'))
    expect(worker).toContain(promptFile('team/delivery-local'))
    expect(orchestrator + worker).not.toMatch(BANNED)
  })
})

it('registers the local skill and the Feishu skill when configured, never the remote-host skill', () => {
  withStore(store => {
    const prompts = local(store, true)
    const skills = prompts.skills(prompts.current().config)
    expect(skills.map(([name]) => name)).toEqual(['feishu', 'local'])
    for (const [, text] of skills) expect(text).not.toMatch(BANNED)
    expect(skills.find(([name]) => name === 'local')![1]).toContain('# Local hub work')
    // The generic CLI notes stay with Feishu; the remote-host notes were split out and are not there.
    expect(skills.find(([name]) => name === 'feishu')![1]).toContain('Check truncations and pagination')
    expect(skills.find(([name]) => name === 'feishu')![1]).not.toContain(promptFile('cli-github'))
  })
})

it('keeps the GitHub compose byte-identical to the checked-in baseline snapshot', () => {
  withStore(store => {
    const prompts = github(store, true)
    const config = defaultPrompts()
    expect(prompts.current().config).toEqual(config)
    // Compared with output rendered at the pre-P3 baseline (fa7e6aa), not with this build's own module defaults.
    const snapshot = baselineSnapshot()
    expect(prompts.compose(config, 'orchestrator')).toBe(snapshot.orchestrator)
    expect(prompts.compose(config, 'worker')).toBe(snapshot.worker)
    const environment = environmentSection(config, baselineVariables())
    const policy = policySection(store.settings(), config)
    expect(snapshot.orchestrator).toBe(composePrompt(config, 'orchestrator', environment, policy))
    const skills = new Map(prompts.skills(config))
    expect([...skills.keys()]).toEqual(['feishu', 'github'])
    expect(skills.get('github')).toContain(promptFile('cli-github'))
  })
})

it('gives each role its own handoff text without the other role\'s tools', () => {
  withStore(store => {
    const prompts = local(store)
    const config = prompts.current().config
    const orchestrator = prompts.compose(config, 'orchestrator')
    const worker = prompts.compose(config, 'worker')
    expect(orchestrator).toContain(promptFile('handoff-local-orchestrator'))
    expect(worker).toContain(promptFile('handoff-local-worker'))
    expect(orchestrator).not.toContain('orchestrator_report')
    expect(worker).not.toContain('orchestrator_reply')
    expect(promptFile('handoff-local-orchestrator')).not.toBe(promptFile('handoff-local-worker'))
    // The shared rules both roles need survive the split, worded for the role that reads them.
    for (const text of [promptFile('handoff-local-orchestrator'), promptFile('handoff-local-worker')]) {
      expect(text).toContain('Model retry diagnostics remain in the model_retry of ticket cards')
    }
    expect(promptFile('handoff-local-orchestrator')).toContain("A worker's empty final preserves its successful report")
    expect(promptFile('handoff-local-worker')).toContain('An empty final preserves a successful report')
  })
})

it('keeps an older team skill named local in GitHub mode and reports it as reserved in local mode', () => {
  withStore(store => {
    const config = { ...defaultPrompts(), skills: { local: 'Our own local notes.' } }
    const onGithub = github(store)
    const teamContent = new Map(onGithub.skills(config)).get('local')!
    expect(teamContent).toBe('Our own local notes.')
    expect(onGithub.reservedSkillNames(config)).toEqual(['local'])
    // GitHub mode keeps the whole team skill as before: team text, team-derived description, no packaged resourceBase.
    const teamRegistration = skillRegistration('local', teamContent, onGithub.builtinSkill('local'))
    expect(teamRegistration.description).toBe('Our own local notes.')
    expect(teamRegistration).not.toHaveProperty('resourceBase')
    const onLocal = local(store)
    expect(new Map(onLocal.skills(config)).get('local')).toBe(sourceSkills.local)
    expect(onLocal.reservedSkillNames(config)).toEqual(['local'])
  })
})

it('shows only the skill parts the current mode registers', () => {
  withStore(store => {
    expect(Object.keys(local(store).parts())).not.toContain('skill/github')
    expect(Object.keys(local(store).parts())).toContain('skill/local')
    expect(Object.keys(github(store).parts())).not.toContain('skill/local')
    expect(Object.keys(github(store).parts())).toContain('skill/github')
  })
})

it('registers the local skill with the packaged description and its directory as resourceBase', () => {
  // What Sessions.bindSkills hands to the scope: metadata from the packaged skill, not from the text.
  const registration = skillRegistration('local', sourceSkills.local, bundledSkills.local)
  expect(registration).toMatchObject({ name: 'dsh-superagent-local', description: bundledSkills.local.description,
    content: sourceSkills.local, source: 'runtime', resourceBase: { kind: 'directory' } })
  expect(registration.resourceBase!.path).toBe(dirname(bundledSkills.local.path))
  expect(registration.resourceBase!.path).toContain('/skills/dsh-superagent-local')
  // A team skill that is not built-in keeps its own text and gets no resourceBase.
  const team = skillRegistration('local', 'Our own local notes.', undefined)
  expect(team).not.toHaveProperty('resourceBase')
  expect(team.description).toBe('Our own local notes.')
})

it('offers the packaged metadata only for skills that are built-in in the current mode', () => {
  withStore(store => {
    const onLocal = local(store)
    expect(onLocal.builtinSkill('local')).toBe(bundledSkills.local)
    expect(onLocal.builtinSkill('github')).toBeUndefined()
    const onGithub = github(store)
    expect(onGithub.builtinSkill('github')).toBe(bundledSkills.github)
    expect(onGithub.builtinSkill('local')).toBeUndefined()
    expect(onGithub.builtinSkill('feishu')).toBe(bundledSkills.feishu)
  })
})

it('keeps one built-in part set per mode, so rendering both modes in one process stays correct', () => {
  const localWork = builtInParts('local')['runtime/work'].text
  expect(localWork).toContain(promptFile('work-local'))
  expect(builtInParts('github')['runtime/work'].text).toContain(promptFile('work'))
  expect(builtInParts('local')['runtime/work'].text).toBe(localWork)
  expect(builtInParts('local')['runtime/admission'].text).toBe(promptFile('admission-local'))
  expect(builtInParts('github')['runtime/admission'].text).toBe(promptFile('admission'))
  expect(builtInParts('local')['runtime/handoff/orchestrator'].text).toBe(promptFile('handoff-local-orchestrator'))
  expect(builtInParts('local')['runtime/handoff/worker'].text).toBe(promptFile('handoff-local-worker'))
})

it('reads the local parts through promptParts with the generated sections filled', () => {
  withStore(store => {
    const prompts = local(store)
    const config = prompts.current().config
    const parts = promptParts(config, 'orchestrator', environmentSection(config, variables()), policySection(store.settings(), config), 'local')
    expect(parts.map(part => part.name)).toEqual(['runtime/shared', 'runtime/orchestrator', 'communication', 'scope', 'delivery', 'runtime/subscriptions',
      'runtime/replies', 'runtime/dispatch', 'runtime/admission', 'runtime/handoff', 'runtime/environment', 'runtime/policy'])
    expect(parts.map(part => part.text).join('\n\n')).not.toMatch(BANNED)
  })
})

it('ships the local skill with the same shape as the bundled Source skills', () => {
  for (const skill of [bundledSkills.local, bundledSkills.github]) {
    expect(skill.description.trim()).not.toBe('')
    expect(skill.path.endsWith('/SKILL.md')).toBe(true)
  }
  expect(sourceSkills.local).toBe(bundledSkills.local.content)
})
