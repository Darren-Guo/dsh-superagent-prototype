// @vitest-environment jsdom
// Local mode on the panel: the two kinds of setup problem and the local copy; the card itself is asserted in panel-source.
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

it('shows a refused Source registration apart from a failed deployment check', async () => {
  goLocal()
  // Two different failures: setup itself cannot resolve the hub, and the GitHub plugin was left registered.
  const refused = problemOf('githubSourceInLocalMode')
  const failed = problemOf('localHubUnset')
  server.setup = localSetup({ problem: refused, deploymentProblem: failed, sourceProblem: refused })
  await mount()
  // The overview shows both rows, each with its own copy: the deployment check failure and the registration.
  expect(text()).toContain(zh.problemSetup)
  expect(text()).toContain(zh['setup.localHubUnset'])
  expect(text()).toContain(zh.problemSourceRegistration)
  expect(text()).toContain(zh['setup.githubSourceInLocalMode'])
  const registration = all('.dt-cards > li').find(row => row.textContent?.includes(zh.problemSourceRegistration))!
  expect(registration.textContent).toContain(zh.problemSourceRegistrationFix)
  // The registration has its own fix text and no Check again button: it is fixed in the profile and by a restart.
  expect(registration.textContent).not.toContain(zh['problemSetupFix.local'])
  expect([...registration.querySelectorAll('button')].some(button => button.textContent?.trim() === zh.setupCheck)).toBe(false)
  // The Deployment page shows the deployment failure as its main problem, and the registration as a hint beside it.
  at({ page: 'settings', query: { group: 'deployment' } })
  await remount()
  expect(text()).toContain(zh['setup.localHubUnset'])
  expect(text()).toContain(zh.deploymentSourceProblem)
  // Neither kind offers Check again here while a registration is refused: that fix is the profile and a restart.
  expect([...document.querySelectorAll('button')].some(button => button.textContent?.trim() === zh.setupCheck)).toBe(false)
})

it('keeps a refused registration off the Deployment page and fires no Check again, showing it on the overview', async () => {
  goLocal()
  const refused = problemOf('githubSourceInLocalMode')
  // Only the registration: setup itself resolved, so there is no deploymentProblem.
  server.setup = localSetup({ problem: refused, sourceProblem: refused, accounts: localAccounts })
  await mount()
  // The overview shows the registration row and no deployment-check failure row.
  expect(text()).toContain(zh.problemSourceRegistration)
  expect(text()).not.toContain(zh.problemSetup)
  at({ page: 'settings', query: { group: 'deployment' } })
  await remount()
  // A registration alone is not the Deployment page's problem: the overview row is its place; no hint and no Check again.
  expect(text()).not.toContain(zh.deploymentSourceProblem)
  expect(text()).not.toContain(zh['setup.githubSourceInLocalMode'])
  expect([...document.querySelectorAll('button')].some(button => button.textContent?.trim() === zh.setupCheck)).toBe(false)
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
    'deploymentLocalOperator', 'deploymentLocalWhere', 'deploymentSourceProblem', 'problemSourceRegistration',
    'problemSourceRegistrationFix'] as const) {
    expect(zh[key], key).toBeTruthy()
    expect(en[key], key).toBeTruthy()
    expect(zh[key]).not.toBe(en[key])
  }
})
