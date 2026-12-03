/** Tests the local prompt set: cold-start defaults, per-mode parts and skills, and byte-identical GitHub output. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Prompts, builtInParts, composePrompt, defaultPrompts, environmentSection, policySection, promptParts } from '../src/app/prompts.ts'
import { bundledSkills, promptFile } from '../src/app/skill-files.ts'
import { sourceSkills } from '../src/app/context.ts'
import { localTeamDefaults } from '../src/app/context-local.ts'
import type { Variable } from '../src/app/execution-environment.ts'

// The words local mode must not teach: a remote account, review requests, its CLI, or landing upstream.
const BANNED = /github|pull request|\bPRs?\b|\bgh \b|merge/i
const variables = (): Variable[] => [{ key: 'DSH_SUPERAGENT_LOCAL_HUB', value: '/srv/project.git', description: { zh: 'hub', en: 'The hub' }, owner: 'local' }]
function withStore<T>(body: (store: Store) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'local-prompts-'))
  const store = new Store(join(dir, 'db'))
  try { return body(store) } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}
const local = (store: Store, feishu = false) => new Prompts(store, () => 100000, variables, () => feishu, () => 'local')
const github = (store: Store, feishu = false) => new Prompts(store, () => 100000, variables, () => feishu, () => 'github')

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

it('keeps the GitHub compose and its skills byte-identical to the module defaults', () => {
  withStore(store => {
    const prompts = github(store, true)
    const config = defaultPrompts()
    expect(prompts.current().config).toEqual(config)
    const environment = environmentSection(config, variables())
    const policy = policySection(store.settings(), config)
    expect(prompts.compose(config, 'orchestrator')).toBe(composePrompt(config, 'orchestrator', environment, policy))
    expect(prompts.compose(config, 'worker')).toBe(composePrompt(config, 'worker', environment))
    expect(prompts.compose(config, 'orchestrator')).toContain(promptFile('orchestrator'))
    const skills = new Map(prompts.skills(config))
    expect([...skills.keys()]).toEqual(['feishu', 'github'])
    expect(skills.get('github')).toContain(promptFile('cli-github'))
  })
})

it('keeps one built-in part set per mode, so rendering both modes in one process stays correct', () => {
  const localWork = builtInParts('local')['runtime/work'].text
  expect(localWork).toContain(promptFile('work-local'))
  expect(builtInParts('github')['runtime/work'].text).toContain(promptFile('work'))
  expect(builtInParts('local')['runtime/work'].text).toBe(localWork)
  expect(builtInParts('local')['runtime/admission'].text).toBe(promptFile('admission-local'))
  expect(builtInParts('github')['runtime/admission'].text).toBe(promptFile('admission'))
  expect(builtInParts('local')['runtime/handoff/orchestrator'].text).toBe(promptFile('handoff-local'))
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
