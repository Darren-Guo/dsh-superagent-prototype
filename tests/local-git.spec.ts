/** Tests the local hub git adapter: hub inspection, branch names, prepare templates, review checks and base sync. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { hubGit, type GitRunner } from '../src/infra/local-git.ts'

const config = { hub: '/srv/project.git', base: 'develop', branchPrefix: 'agent/' }
/** A fake git runner that answers by argv and records every call. */
function fake(answer: (argv: string[]) => string | Error): { run: GitRunner; calls: { argv: string[]; cwd: string }[] } {
  const calls: { argv: string[]; cwd: string }[] = []
  const run: GitRunner = async (argv, cwd) => {
    calls.push({ argv, cwd })
    const result = answer(argv)
    if (result instanceof Error) throw result
    return result
  }
  return { run, calls }
}
const revision = (argv: string[]): string => argv.includes('--is-bare-repository') ? 'true\n' : 'abc123\n'

describe('inspecting the hub', () => {
  it('reports that the hub is bare and the commit its base branch names', async () => {
    const { run, calls } = fake(revision)
    expect(await hubGit(config, run).inspect()).toEqual({ bare: true, baseSha: 'abc123' })
    expect(calls).toEqual([
      { argv: ['git', '--git-dir=/srv/project.git', 'rev-parse', '--is-bare-repository'], cwd: '/srv/project.git' },
      { argv: ['git', '--git-dir=/srv/project.git', 'rev-parse', '--verify', 'refs/heads/develop'], cwd: '/srv/project.git' },
    ])
  })
  it('stops at the first answer when the hub is not bare', async () => {
    const { run, calls } = fake(() => 'false\n')
    expect(await hubGit(config, run).inspect()).toEqual({ bare: false, baseSha: '' })
    expect(calls).toHaveLength(1)
  })
  it('reports a hub git cannot read as not bare instead of throwing', async () => {
    const { run } = fake(() => new Error('not a git repository'))
    expect(await hubGit(config, run).inspect()).toEqual({ bare: false, baseSha: '' })
  })
  it('leaves baseSha empty when the base branch does not exist', async () => {
    const { run } = fake(argv => argv.includes('--is-bare-repository') ? 'true\n' : new Error('unknown revision'))
    expect(await hubGit(config, run).inspect()).toEqual({ bare: true, baseSha: '' })
  })
})

describe('ticket branches and prepare templates', () => {
  it('names a ticket branch by prefixing its short name', () => {
    expect(hubGit(config, fake(revision).run).branchName('t-0123456789ab')).toBe('agent/t-0123456789ab')
  })
  it('returns the clone template by default, from environment variables only', () => {
    const git = hubGit(config, fake(revision).run)
    const script = git.prepareTemplate()
    expect(script).toBe(git.prepareTemplate('clone'))
    expect(script).toBe('git clone --branch "$DSH_SUPERAGENT_LOCAL_BASE" "$DSH_SUPERAGENT_LOCAL_HUB" "$DSH_SUPERAGENT_NAME" &&\n'
      + 'git -C "$DSH_SUPERAGENT_NAME" switch -c "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME"')
    expect(script).not.toContain(config.hub)
  })
  it('returns the worktree template, whose fetch refspec cannot refuse a checked-out branch', () => {
    const script = hubGit(config, fake(revision).run).prepareTemplate('worktree')
    expect(script).toContain('git -C "$cache" config remote.origin.fetch \'+refs/heads/*:refs/remotes/origin/*\'')
    expect(script).toContain('git --git-dir="$cache" worktree add -b "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME"')
    expect(script).toContain('"origin/$DSH_SUPERAGENT_LOCAL_BASE"')
    expect(script).not.toContain('mirror')
  })
  it('keeps both templates identical to the ones the design document shows', () => {
    const design = readFileSync(new URL('../docs/local-mode-design.md', import.meta.url), 'utf8')
    const git = hubGit(config, fake(revision).run)
    expect(design).toContain(git.prepareTemplate('clone'))
    expect(design).toContain(git.prepareTemplate('worktree'))
  })
})

describe('commands a person runs', () => {
  it('gives every review check its command and the result that passes', () => {
    const git = hubGit(config, fake(revision).run)
    expect(git.reviewChecks({ base: 'develop', branch: 'agent/t-1', authorName: 'Local Bot', authorEmail: 'bot@local' })).toEqual([
      { argv: ['git', '-C', '/srv/project.git', 'merge-base', '--is-ancestor', 'develop', 'agent/t-1'],
        expect: 'exits 0: the branch is built on the base' },
      { argv: ['git', '-C', '/srv/project.git', 'log', '--format=%h %s', 'develop..agent/t-1'],
        expect: 'only this ticket\'s commits' },
      { argv: ['git', '-C', '/srv/project.git', 'log', '--format=%an <%ae>', 'develop..agent/t-1'],
        expect: 'Local Bot <bot@local>' },
      { argv: ['git', '-C', '/srv/project.git', 'diff', 'develop...agent/t-1'],
        expect: 'no PRIVATE KEY, ghp_, or xoxb- in the diff' },
      { argv: ['git', '-C', '/srv/project.git', 'remote', '-v'],
        expect: 'no output: the hub has no remote to push to' },
    ])
  })
  it('runs no command while producing them', async () => {
    const { run, calls } = fake(revision)
    const git = hubGit(config, run)
    git.reviewChecks({ base: 'develop', branch: 'agent/t-1', authorName: 'Local Bot', authorEmail: 'bot@local' })
    git.baseSyncCommands('https://example.com/project.git')
    expect(calls).toEqual([])
  })
  it('syncs the hub base with a fast-forward fetch rather than forcing', () => {
    const commands = hubGit(config, fake(revision).run).baseSyncCommands('https://example.com/project.git')
    expect(commands).toEqual([['git', '-C', '/srv/project.git', 'fetch', 'https://example.com/project.git', 'refs/heads/develop:refs/heads/develop']])
    expect(commands.flat().join(' ')).not.toContain('+refs/heads')
  })
})
