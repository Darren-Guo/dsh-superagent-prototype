/** Tests local-mode copy coverage and the model-facing word ban in the local prompt set. */
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { SETUP_PROBLEMS, type SetupCode, type SetupPlace } from '../src/setup.ts'
import { builtInParts } from '../src/app/prompts.ts'
import { bundledSkills } from '../src/app/skill-files.ts'

const LOCAL_KEYS = ['deploymentLocal', 'deploymentLocalHint', 'deploymentLocalHub', 'deploymentLocalUpstream', 'deploymentLocalBase',
  'deploymentLocalOperator', 'deploymentLocalWhere', 'deploymentSourceProblem', 'problemSourceRegistrationFix',
  'problemSourceRegistration'] as const

it('words every Setup problem and every place that fixes one, in both languages', () => {
  const missing = (key: string) => !(key in zh) || !(key in en)
  expect(Object.keys(SETUP_PROBLEMS).filter(code => missing(`setup.${code}`))).toEqual([])
  const places = [...new Set(Object.values(SETUP_PROBLEMS).map(([place]) => place))] as SetupPlace[]
  expect(places.filter(place => missing(`problemSetupFix.${place}`))).toEqual([])
  // Every local code has a local place and copy, so the panel can show it on the local card.
  for (const code of Object.keys(SETUP_PROBLEMS) as SetupCode[]) {
    const [place] = SETUP_PROBLEMS[code]
    if (place === 'local') expect(missing(`setup.${code}`), code).toBe(false)
  }
})

it('fixes a refused registration by a profile change and a restart, not by Check again', () => {
  expect(zh.deploymentSourceProblem).toContain('重启服务')
  expect(zh.deploymentSourceProblem).not.toContain('然后重新检查')
  expect(en.deploymentSourceProblem).toContain('restart the service')
  expect(en.deploymentSourceProblem).not.toContain('check again')
})

it('has both languages for the local deployment and problem copy, and they differ', () => {
  for (const key of LOCAL_KEYS) {
    expect(zh[key], key).toBeTruthy()
    expect(en[key], key).toBeTruthy()
    expect(zh[key]).not.toBe(en[key])
  }
})

it('keeps the model-facing word topic out of the local prompts and skills', () => {
  const local = Object.values(builtInParts('local')).map(part => part.text).join('\n\n')
  const skills = [bundledSkills.local.content, bundledSkills.feishu.content].join('\n\n')
  expect(local).not.toMatch(/\btopics?\b/i)
  expect(skills).not.toMatch(/\btopics?\b/i)
})

it('names the local place in the setup problem copy table', () => {
  const localCodes = (Object.keys(SETUP_PROBLEMS) as SetupCode[]).filter(code => SETUP_PROBLEMS[code][0] === 'local')
  expect(localCodes).toEqual(expect.arrayContaining(['localHubUnset', 'localHubNotAbsolute', 'localHubUnreadable', 'localHubNotBare',
    'localBaseMissing', 'localOperatorUnset', 'localAuthorInvalid', 'localEnvironmentWrong', 'githubSourceInLocalMode']))
  // A typed key the panel can ask for without falling back to the raw key.
  for (const code of localCodes) expect(Object.hasOwn(zh, `setup.${code}`), code).toBe(true)
})
