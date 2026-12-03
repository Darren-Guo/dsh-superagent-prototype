// @vitest-environment jsdom
// Local mode on the panel: the deployment rows, the local Source card, and the two kinds of setup problem.
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, at, click, text, all, field, tab, settle } from './fixtures/panel.tsx'
import { MACHINE, problemOf, server } from './fixtures/panel-server.ts'

usePanel()
const localAccounts = { mode: 'local' as const, local: { hub: '/srv/project.git', upstream: '', base: 'main', operator: 'operator',
  authorName: 'Local Bot', authorEmail: 'bot@local' } }
const localSetup = (overrides: Partial<typeof server.setup> = {}) => ({ machine: MACHINE, mode: 'local' as const, problem: null,
  feishuProblem: null, accounts: localAccounts, ...overrides })
const goLocal = () => {
  server.mode = 'local'
  server.setup = localSetup()
  server.settings = { ...server.settings, sources: { local: { enabled: true,
    config: { hub: '/srv/project.git', upstream: '', base: 'main', operator: 'operator' } } } }
}

it('distinguishes a refused Source registration from a failed deployment check', async () => {
  goLocal()
  const refused = problemOf('githubSourceInLocalMode')
  server.setup = localSetup({ problem: refused, sourceProblem: refused })
  await mount()
  // The overview row names the registration, not a generic setup failure.
  expect(text()).toContain(zh.problemSourceRegistration)
  expect(text()).toContain(zh['setup.githubSourceInLocalMode'])
  expect(text()).toContain(zh['problemSetupFix.local'])
  at({ page: 'settings', query: { group: 'deployment' } })
  await remount()
  // The Deployment page keeps the same precedence and says what to do about the profile.
  expect(text()).toContain(zh['setup.githubSourceInLocalMode'])
  expect(text()).toContain(zh.deploymentSourceProblem)
})

it('keeps the local card readable while its configuration is still empty', async () => {
  server.mode = 'local'
  server.setup = localSetup()
  server.settings = { ...server.settings, sources: {} }
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const card = all('.dt-card').find(item => item.textContent?.includes('本地'))!
  expect(card).toBeDefined()
  expect(field<HTMLInputElement>('本地 hub').value).toBe('')
  // Both panel entry points answer: the state the panel already loaded and the Source list it renders.
  expect(server.requests.some(request => request.path === 'state')).toBe(true)
  expect(server.requests.some(request => request.path === 'settings')).toBe(true)
  await click(tab(zh['tab.source']))
  await settle()
  expect(server.requests.some(request => request.path === 'sources')).toBe(true)
})

it('has both languages for the local deployment copy', () => {
  for (const key of ['deploymentLocal', 'deploymentLocalHint', 'deploymentLocalHub', 'deploymentLocalUpstream', 'deploymentLocalBase',
    'deploymentLocalOperator', 'deploymentLocalWhere', 'deploymentSourceProblem', 'problemSourceRegistration'] as const) {
    expect(zh[key], key).toBeTruthy()
    expect(en[key], key).toBeTruthy()
    expect(zh[key]).not.toBe(en[key])
  }
})
