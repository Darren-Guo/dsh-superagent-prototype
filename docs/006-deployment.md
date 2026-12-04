# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent GitHub account.** The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot for chat requests.
- **Or a local hub instead of the GitHub account**, with `mode: local`: requests come from the main Session, workers deliver branches to a bare hub, and the operator reviews and pushes upstream by hand. See [Local mode](#local-mode) below.

Plugin configuration holds the state directory, machine limits and the mode. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48 or later. Source CLI fields must point to `gh` or `lark-cli` wrappers; the host relies on their subcommands and output formats.
- A repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone from which the prepare command can add worktrees. Install `git-lfs` if that repository uses Git LFS.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.5
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public and matches `engines.dsh` (`^0.2.2-rc.5`); a later 0.2.x within that range also works. An older host (0.2.1 or earlier) lacks the subagent API (`waitForTreeWork`, `listDescendants`, `interrupt`) this build calls: it is refused at startup with a `worker` health problem naming the missing methods, so upgrade DSH instead of downgrading the plugin.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Local mode

`mode: local` runs dsh-superagent without a GitHub account. The operator asks in the main Session, the worker commits to a branch in a local bare hub, and a person reviews that branch and pushes it upstream by hand. Only the mode and the GitHub plugin switch live in `cordis.patch.yml`; everything else is panel configuration.

> **Before first start, confirm a model provider works in this profile.** The Web profile template points at the DeepSeek account, and a fresh profile may have no usable model or an exhausted quota; the main Session then fails before any request reaches `orchestrator_request`, which looks like the local setup not working. Open a plain conversation in the profile (or configure a provider in its model settings) and make sure it answers before creating the hub. [Local mode](#local-mode) below assumes that check passed.

### What runs locally

- The same dedicated profile, state directory, presets and web panel. No agent GitHub account, no `gh`, and no GitHub credentials.
- One `local` Source instead of the GitHub Source. Feishu stays optional and works as in GitHub mode.
- A bare hub the operator creates and owns. It holds the base branch that Tickets start from and the `ticket/<name>` branches they deliver.
- Setup checks for the hub, the base branch, the operator and the author. No repository, account, CLI or credential checks run.
- A worker git configuration with one commit identity, the configured author. Nothing pushes to the recorded upstream.

The local Source card has seven editable fields: `hub` (absolute path of the bare hub), `upstream` (recorded for the operator; the plugin never pushes it), `base` (branch new Ticket branches start from, `main` by default), `branchPrefix` (`ticket/` by default), `operator` (written to the Trigger actor; empty takes the OS user name), `authorName` and `authorEmail` (the commit identity). It also shows facts: the hub path and the base commit's short sha.

### Install a local deployment

1. Create the hub and its base branch outside dsh-superagent:

   ```sh
   git init --bare <workspace>/project.git
   git -C <workspace>/upstream push <workspace>/project.git HEAD:refs/heads/main
   # or import the upstream's branches:
   # git -C <workspace>/project.git fetch <upstream-url> '+refs/heads/*:refs/heads/*'
   ```

   The plugin does not initialize the hub or write the operator's directory tree.

2. Install the profile as under [Install](#install), then replace its `dsh-superagent` entry and disable the GitHub Source plugin in `cordis.patch.yml`:

   ```yaml
   - id: dsh-superagent
     config:
       stateDir: <absolute path, for example /home/me/.dsh/state/superagent>
       mode: local
   - id: dsh-superagent-github
     disabled: true
   ```

   [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) carries the same block, commented.

3. Start the service. Before the hub is set, `GET state` reports `mode: local`, `accounts: null` and `problem.code: localHubUnset`; the panel stays readable and the local card shows its empty form.
4. In **Sources → 本地**, fill the seven fields and save. Saving runs the local checks and restarts dsh-superagent. A wrong value appears on this card with the local `place`, never on the Deployment page as a generic setup failure.
5. In **Policy → 本地**, add the operator and any local users who may ask for work to the allowed list. Until the list has someone, `orchestrator_request` refuses with a message naming the local user and the list to add them to.
6. In the main Session, ask for work. The model calls `orchestrator_request`; the Ticket, its thread, its acknowledgement and its branch follow the same flow as in GitHub mode from there.

A Feishu bot can be enabled alongside local mode for chat requests. Its messages reach Tickets as in GitHub mode; the local Source does not create inferred candidates.

### Mode switch

Switching is a configuration edit and a restart; there is no panel switch.

- **GitHub → local:** add `mode: local`, set `dsh-superagent-github` to `disabled: true`, restart. The local Source appears. The GitHub Source's stored settings remain in the database but its plugin no longer registers.
- **local → GitHub:** remove `mode: local` (or set `github`) and re-enable `dsh-superagent-github`, restart. The stored local Source block stays and is listed as a `missing` card; it cannot be removed from the settings panel, so ignore it. Prompt revisions saved in local mode keep their text; check the three team sections after switching (see [004 Prompts](004-prompts.md#deployment-modes)).
- **A GitHub Source left enabled in local mode** is refused at registration instead of failing setup: `GET state` keeps `problem` and `sourceProblem` as `githubSourceInLocalMode`, `GET overview` shows a `source-registration` row, and the Deployment page shows no registration problem by itself. Disable the plugin in the profile and restart; the **Check again** button is not offered for this problem because checking again cannot fix it, and `POST setup/check` answers `{ "restarting": false, "problem": … }`.

### Prepare templates

`executor.prepare` is an `sh -c` script run once per Ticket, in the execution root (the parent of the Ticket directory), with a ten-minute timeout. It receives the ticket variables from [003 Execution](003-execution.md#execution-variables) and the six `DSH_SUPERAGENT_LOCAL_*` variables: hub, upstream, base, branch prefix and the author name and email. The starting point of both templates is the hub's base branch, never the upstream.

Template A, a full clone per Ticket (the default):

```sh
git clone --branch "$DSH_SUPERAGENT_LOCAL_BASE" "$DSH_SUPERAGENT_LOCAL_HUB" "$DSH_SUPERAGENT_NAME" &&
git -C "$DSH_SUPERAGENT_NAME" switch -c "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME"
```

It copies the whole repository per Ticket. It is simple and fine for small repositories; with large histories or binary assets it is slower and uses more disk.

Template B, a shared object store with a worktree (for large repositories; you write it into the setting yourself):

```sh
cache=/absolute/path/to/cache.git
[ -d "$cache" ] || git clone --bare "$DSH_SUPERAGENT_LOCAL_HUB" "$cache"
git -C "$cache" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git -C "$cache" fetch origin
git --git-dir="$cache" worktree add -b "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME"   "$PWD/$DSH_SUPERAGENT_NAME" "origin/$DSH_SUPERAGENT_LOCAL_BASE"
```

The explicit fetch refspec matters: a plain bare clone writes only `FETCH_HEAD`, so `origin/$BASE` would not resolve, and a mirror clone sets `remote.origin.mirror`, which rejects the worker's explicit push refspec. The worktree shares the object store, so one Ticket's aggressive `git gc` affects others, and deleting a Ticket directory leaves a stale worktree record that needs `git worktree prune` in the cache.

Both templates start from the hub. When the upstream advances, the operator updates the hub's base branch; otherwise new Tickets start behind. The plugin neither fetches nor pushes the upstream.

### From review to manual push

The worker reports the branch, its commit and the author. Review it in the hub before anything reaches the upstream:

```sh
HUB=<workspace>/project.git
BRANCH=ticket/<name>
BASE=main

git -C "$HUB" log --oneline "$BASE..$BRANCH"
git -C "$HUB" diff --stat "$BASE...$BRANCH"
git clone "$HUB" /tmp/review && git -C /tmp/review switch "$BRANCH"
(cd /tmp/review && <run the project's tests>)
git -C "$HUB" push <upstream-url> "refs/heads/$BRANCH:refs/heads/$BRANCH"
```

| Check | Command | If it fails |
| --- | --- | --- |
| The branch starts from the hub's base | `git -C "$HUB" merge-base --is-ancestor "$BASE" "$BRANCH"` | Ask the worker to rebase onto the hub's base |
| Only this Ticket's commits are on it | `git -C "$HUB" log --format='%h %s' "$BASE..$BRANCH"` | Stop and have the worker rewrite the branch |
| The author is the configured identity | `git -C "$HUB" log --format='%an <%ae>' "$BASE..$BRANCH"` | Compare with the local card; if different, check `<stateDir>/worker-gitconfig` |
| No credentials or large files | `git -C "$HUB" diff "$BASE...$BRANCH"` then grep for `PRIVATE KEY`, `ghp_`, `xoxb-`; inspect `--stat` for large files | Stop, remove them, push again |
| The tests really ran | The clean clone above | Do not push until they pass |
| The hub has no remote | `git -C "$HUB" remote -v` prints nothing | Remove the remote; the plugin must not gain a push target |

If the upstream is GitHub, open the pull request from the pushed branch with your own account; dsh-superagent does not take part in that review, its checks or its merge.


## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`. Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages. In local mode the same page shows the local card instead: hub, upstream, base, branch prefix, operator and author, as in [Install a local deployment](#install-a-local-deployment).
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   List personal CLIs, such as one signed in to your own account, as blocked commands. In local mode the prepare command creates the Ticket directory from the hub; [Prepare templates](#prepare-templates) gives the two templates.
4. **Prompts.** Set the team sections: in GitHub mode the GitHub disclosure line, review bots, the commit author and the auto-merge condition; in local mode the local conversation, scope and branch-delivery text. See [004 Prompts](004-prompts.md).

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` (the merged problem old consumers read), optional `deploymentProblem` (setup's own failure) and optional `sourceProblem` (a refused Source registration), each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them. `mode: 'local'` appears only in local mode, where `accounts` is `{ mode: 'local', local: { hub, upstream, base, operator, authorName, authorEmail } }`; GitHub mode keeps its original `accounts` shape. Also `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `{ "restarting": true }`. Refused when setup has nothing to fix. With a refused Source registration it answers `200 { "restarting": false, "problem": … }` instead of a 400, so a caller learns that checking again cannot fix it |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults` for the current mode, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, `skillPrefix`, which Sessions load a skill's name under, `localMode`, and `reservedSkills`, team skill names that collide with a built-in one (the response's `parts` already hides the skill part the current mode does not register). Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"

In local mode the Source block is `local`:

```sh
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:local \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"hub\": \"/home/me/work/project.git\", \"upstream\": \"\", \"base\": \"main\",
    \"branchPrefix\": \"ticket/\", \"operator\": \"me\", \"authorName\": \"Local Bot\", \"authorEmail\": \"bot@local\"}}, \"revision\": $rev}"
```

The allowed list is part of that Source's Policy block, as for every Source.
```

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

In local mode setup instead verifies that the hub path is absolute, readable and a bare repository, that its base branch exists, that the operator is usable and that the author is a name and email git accepts. It writes the same kind of worker environment: command shims (`gh` fails with the local-mode explanation; blocked commands fail), and a `worker-gitconfig` with `user.useConfigOnly=true` and the configured author. A mismatch in that file stops setup; a wrong hub, base or author appears as a Setup problem on the local card.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

In local mode, ask for the work in the main Session instead. The agent calls `orchestrator_request`, Overview shows the Ticket, and the worker delivers a `ticket/<name>` branch to the hub; the acknowledgement and result appear in the same conversation. Review the branch and push it upstream as described in [From review to manual push](#from-review-to-manual-push).

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

In local mode, also check two things after an upgrade. If the prompts page warns that a team skill named `local` collides with the built-in local skill, rename it: GitHub mode keeps the team text but refuses to save the reserved name, local mode registers the built-in skill and ignores the team one. And after a mode switch, compare the three team sections with the new mode's defaults; saved prompt revisions keep the text from when they were saved, so use **Restore defaults** where the old GitHub text is no longer right.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
| `The local Source names no hub.` | Fill `hub` on the 本地 card with the absolute path of the bare hub |
| `The local hub … is not an absolute path.` / `… is not a readable directory.` / `… is not a bare repository; create it with git init --bare.` | Fix the path or create the hub; checks run again when the card is saved |
| `The local hub has no branch main; push the upstream base branch into the hub.` | Push the base branch into the hub, or set `base` to a branch the hub has |
| `The local operator is not set and the OS user name is empty.` | Set `operator` on the 本地 card |
| `The author name or email … cannot be written to the git configuration.` | Use a plain name and email without newlines or git configuration syntax |
| `The agent git configuration is not in local mode: …` | Remove or move `<stateDir>/worker-gitconfig`; setup rewrites it, and refuses a file it did not write |
| `The GitHub Source is installed and enabled in local mode; disable dsh-superagent-github in the profile configuration.` | Disable that plugin row in `cordis.patch.yml` and restart. This is a `source-registration` problem, not a deployment failure: no **Check again** button is shown, and `POST setup/check` returns `{ "restarting": false, "problem": … }` |
| The prompts page warns that a team skill named `local` collides with a built-in skill | Rename the team skill. GitHub mode keeps the team text but refuses to save the reserved name; local mode registers the built-in skill and ignores the same-named team one |
| After switching to local mode the agents still read GitHub instructions | Saved prompt revisions keep their text. Compare the three team sections with the local defaults on the prompts page and use **Restore defaults** where needed |
| A local Ticket has no branch in the hub after a retry | The prepare command failed and its output is in the Ticket; fix the template or the hub, then retry. A branch is pushed by the worker, not by prepare |