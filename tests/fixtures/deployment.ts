/** Default deployment and machine fixtures for tests. */
import type { Volatile } from '@deepseek-ai/cordis'
import type { GithubDeployment, LocalDeployment, Machine } from '../../src/deployment.ts'

/** Mutable Volatile reference for simulating live configuration updates. */
export const reference = <T>(value: T): Volatile<T> & { set(next: T): void } => {
  let current = value
  return { get: () => current as never, set: next => { current = next } }
}
export const testMachine = (overrides: Partial<Machine> = {}): Machine => ({
  stateDir: '/tmp/dsh-superagent-test', promptMaxChars: reference(100000), admissionContextMaxPages: reference(10),
  admissionContextTimeoutMs: reference(15000), ...overrides,
})
export const testDeployment = (overrides: Partial<GithubDeployment> = {}): GithubDeployment => ({
  ...testMachine(), mode: 'github', repository: 'acme/widgets',
  github: { cli: '/bin/false', login: 'agent-bot', noreply: '7+agent-bot@users.noreply.github.com' },
  feishu: { cli: '/bin/false', botId: 'ou_bot', appId: 'cli_bot', brand: 'feishu', name: 'Widgets Bot' },
  ...overrides,
})
/** A resolved local deployment: a hub with its base commit and the identity workers commit as. */
export const testLocalDeployment = (overrides: Partial<LocalDeployment> = {}): LocalDeployment => ({
  ...testMachine(), mode: 'local',
  local: { hub: '/srv/project.git', upstream: 'https://example.com/project.git', base: 'main', branchPrefix: 'ticket/',
    operator: 'operator', authorName: 'Local Bot', authorEmail: 'bot@localhost', baseSha: '0123456789abcdef0123456789abcdef01234567' },
  ...overrides,
})
