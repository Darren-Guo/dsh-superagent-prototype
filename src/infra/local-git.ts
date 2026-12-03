/**
 * Read-only git checks and command builders for a local hub: a bare repository that stands in for a GitHub repository.
 * Every function is pure or reads git through the injected `GitRunner`; nothing here creates worktrees, commits or pushes,
 * and errors stay plain values so the deployment layer maps them to Setup problems.
 */
export interface GitRunner {
  /** Runs git and returns its stdout; a failing command throws. */
  (argv: string[], cwd: string): Promise<string>
}

export interface LocalGitConfig {
  /** Absolute path of the bare hub repository. */
  hub: string
  /** Branch of the hub that a ticket branch starts from. */
  base: string
  /** Prefix of a ticket branch name, such as `ticket/`. */
  branchPrefix: string
}

export interface LocalGit {
  /** Whether the hub is a bare repository and the commit its base branch names; plain data, never a Setup error. */
  inspect(): Promise<{ bare: boolean; baseSha: string }>
  /** The ticket branch name; this is the only place the rule lives. */
  branchName(ticketName: string): string
  /** The default prepare script; it uses environment variables instead of hard-coded paths and ticket names. */
  prepareTemplate(variant?: 'clone' | 'worktree'): string
  /** Commands a person runs or reads to review a ticket branch, each with the result that passes. */
  reviewChecks(ref: { base: string; branch: string; authorName: string; authorEmail: string }): { argv: string[]; expect: string }[]
  /** Commands that bring upstream commits into the hub; generated only, never run here. */
  baseSyncCommands(upstreamUrl: string): string[][]
}

/** Template A: every ticket clones the hub completely. */
const CLONE_TEMPLATE = [
  'git clone --branch "$DSH_SUPERAGENT_LOCAL_BASE" "$DSH_SUPERAGENT_LOCAL_HUB" "$DSH_SUPERAGENT_NAME" &&',
  'git -C "$DSH_SUPERAGENT_NAME" switch -c "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME"',
].join('\n')

/**
 * Template B: one bare cache and a worktree per ticket. The explicit `remote.origin.fetch` refspec keeps fetch away from
 * `refs/heads/*`, so a fetched base cannot block a branch the ticket already checked out; a mirror clone would.
 */
const WORKTREE_TEMPLATE = [
  'cache=/absolute/path/to/cache.git',
  '[ -d "$cache" ] || git clone --bare "$DSH_SUPERAGENT_LOCAL_HUB" "$cache"',
  'git -C "$cache" config remote.origin.fetch \'+refs/heads/*:refs/remotes/origin/*\'',
  'git -C "$cache" fetch origin',
  'git --git-dir="$cache" worktree add -b "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME" \\',
  '  "$PWD/$DSH_SUPERAGENT_NAME" "origin/$DSH_SUPERAGENT_LOCAL_BASE"',
].join('\n')

/**
 * Binds one hub configuration to a git runner.
 * `inspect` reports a failed bare-repository read as `{ bare: false }` and a failed base read as an empty `baseSha`,
 * leaving the choice of Setup error to `resolveLocal`.
 */
export function hubGit(config: LocalGitConfig, run: GitRunner): LocalGit {
  const gitDir = `--git-dir=${config.hub}`
  const runner = (args: string[]): Promise<string> => run(['git', gitDir, ...args], config.hub)
  return {
    async inspect() {
      let bare: boolean
      try { bare = (await runner(['rev-parse', '--is-bare-repository'])).trim() === 'true' }
      catch { return { bare: false, baseSha: '' } }
      if (!bare) return { bare, baseSha: '' }
      let baseSha = ''
      try { baseSha = (await runner(['rev-parse', '--verify', `refs/heads/${config.base}`])).trim() }
      catch { /* The base branch does not exist; resolveLocal reports it. */ }
      return { bare, baseSha }
    },
    branchName: ticketName => `${config.branchPrefix}${ticketName}`,
    prepareTemplate: variant => variant === 'worktree' ? WORKTREE_TEMPLATE : CLONE_TEMPLATE,
    reviewChecks: ({ base, branch, authorName, authorEmail }) => [
      { argv: ['git', '-C', config.hub, 'merge-base', '--is-ancestor', base, branch],
        expect: 'exits 0: the branch is built on the base' },
      { argv: ['git', '-C', config.hub, 'log', '--format=%h %s', `${base}..${branch}`],
        expect: 'only this ticket\'s commits' },
      { argv: ['git', '-C', config.hub, 'log', '--format=%an <%ae>', `${base}..${branch}`],
        expect: `${authorName} <${authorEmail}>` },
      { argv: ['git', '-C', config.hub, 'diff', `${base}...${branch}`],
        expect: 'no PRIVATE KEY, ghp_, or xoxb- in the diff' },
      { argv: ['git', '-C', config.hub, 'remote', '-v'],
        expect: 'no output: the hub has no remote to push to' },
    ],
    // A fast-forward fetch without `+`: a non-fast-forward fails, so the person decides what to do with hub commits.
    baseSyncCommands: upstreamUrl => [['git', '-C', config.hub, 'fetch', upstreamUrl, `refs/heads/${config.base}:refs/heads/${config.base}`]],
  }
}
