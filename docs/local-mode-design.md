# dsh-superagent 全本地化改造设计（local mode，v4）

- 版本：v4，2026-12-03。v3（1608 行）经 R3 窄核 FAIL 2/5；本版只做机械一致性修正，不扩写、不加新章节
- 评审报告：同工作区 `team-logs/design-review-R1.md`（R1，20 条）、`team-logs/design-review-R2.md`（R2，13 条）与 `team-logs/design-verify-R3.md`（R3 窄核，5 条判定）
- 基线：提交 `8c32a9d`，分支 `guozhongkai/local-mode`
- 合并说明：模块化增补已并入第 13 至 17 节，原增补文件已删除，全仓只剩这一份方案
- 对照图：`/Users/guozhongkai/Documents/deepseek-harness/default-workspace/diagrams/superagent-changes.mmd`（同目录有 png、svg）
- 状态：方案，未实现

## 1. 目标、非目标与已定决策

目标只有一条主线：操作者在 dsh-superagent 的主会话里说需求，工单在本地目录里执行，代码提交到本机的 git 裸仓（下称 hub），人 review 后自己把分支推到上游远端。全程不需要 GitHub 账号，也不需要 `gh` 登录。

拆开是 5 件事：

1. 主会话新增工具 `orchestrator_request`，把操作者的话变成一条本地 Source 的 Trigger。
2. 新增本地 Source kind，承接 Trigger，线程按话题划分，回复回到主会话。
3. Setup 从「必须有 GitHub 仓库与 gh 账号」改成「按 mode 二选一」，本地模式校验 hub，GitHub 模式行为不变。
4. 执行侧：prepare 命令从 hub 取起点，worker 提交并推 `ticket/<name>` 分支到 hub，不开 PR。
5. 交付侧：worker 报告回主会话；人 review 后手动推上游，插件不做任何自动转发。

非目标，明确不做：

- 不做自动 push 上游、自动开 PR/MR、自动合并。上游远端在插件里只是配置里的一个字符串，没有任何代码路径会写它。
- 第一版不做目录投递 Source 与 CLI Source。第 4 节给接口与预留方式，不实现。
- 不改 domain 的授权规则本身：不新增 Mandate basis 种类，不绕过 Gate。
- 不做多操作者隔离，也不做多个 hub。本地模式假定一台机器、一个 OS 用户、一个 hub。
- 不做 hub 的容量治理、备份、GC。第 8.6 节只给操作步骤。

### 1.1 已定决策

四条已由人决定，不再列为待定项。后文凡涉及这四点的段落以此为准。

| 编号 | 决定 | 影响 |
| --- | --- | --- |
| D1 | 线程按话题分。线程键 `local:<slug>`，模型可见名统一叫 `thread`（模型面禁用 `topic` 一词，见 C24） | §5.3、§5.4、§6.1、§6.3 |
| D2 | 投递即接单。`accept` 默认 true；只有显式 `accept:false` 才留给 Eval 或后手 `orchestrator_route` | §6.2、§6.4、§10 |
| D3 | `upstream` 配置项要填，但插件不写它。它只出现在面板、环境变量与人工 push 的命令里 | §5.2、§8.1、§8.5 |
| D4 | 提示词不改公共常量。本地文本放新增的 `context-local.ts` 与本地专用文件，`context.ts` 的 GitHub 默认值保持不动 | §9.1、§9.2 |

## 2. 现状约束

这一节是本设计的依据，后面章节用 `C1`…`C27` 引用。行号按基线 `8c32a9d`。

| 编号 | 约束 | 证据 |
| --- | --- | --- |
| C1 | 插件配置只有 4 个键，`stateDir` 必填，其余键 volatile（改了不重启） | `src/deployment.ts:15` `Config`；`:38` `machineOf`（未知键直接抛错） |
| C2 | `Deployment` 把 `repository: string` 与 `github` 定为必填字段 | `src/deployment.ts:53` `Deployment` |
| C3 | 部署解析强制仓库与 gh 账号：`repository` 为空抛 `repositoryUnset`，再用 `gh api user`、`repos/<remote>` 检查账号与 push 权限 | `src/deployment.ts:87` `resolveDeployment`，`:91`、`:99`、`:104`；错误码在 `src/setup.ts:5`，`repositoryUnset` 在 `:9` |
| C4 | Setup 不通过时整个 orchestrator 停住 | `src/app/setup.ts:76` `Setup.resolve` 依次做 `resolveDeployment`(`:79`)、`resolveFeishuBot`(`:80`)、`writeEnvironment`(`:91`)、`applyEnvironment`(`:92`)、`verifyEnvironment`(`:93`)；`src/app/runtime.ts:204` 在 `setup.run` 返回 false 时只写健康状态就 return；`runtime.ts:200` `paused()` 与 `src/app/passes.ts:58` `pump` 都以 `configured()` 为前提 |
| C5 | worker 的 git 环境写死 GitHub 凭据 helper 与 url 改写，固定只允许 gh、git、lark-cli 三个 shim | `src/infra/environment.ts:79` `writeEnvironment`，`:87` `shim`，`:100` 起写 gh 与 lark-cli，`:18` `WORKER_COMMANDS`，`:23` `credentialHelper` |
| C6 | 启动校验只认 github 凭据 helper 那一串值 | `src/infra/environment.ts:138` `verifyEnvironment`；调用点 `src/app/setup.ts:93` |
| C7 | Source 插件接口齐全，但 Channel 适配器只拿到 `commands`，`SourceContext` 没有主会话入口 | `src/sources/kind.ts:85` `SourceKind`，`:98` `scope`，`:100` `channel`，`:102` `threadContext`，`:108` `policy`，`:112` `environment`；`src/sources/host.ts:31` `SourceContext`；`src/app/source-context.ts:26` `SourceContextDeps.receive` |
| C8 | Gate 对「在允许名单里 + 明确点名」直接给 explicit；Eval 模式默认 `observe` | `src/policy.ts:191` `gate`，`:197`；`:84` `EvalConfigSchema.mode` 默认 `observe` |
| C9 | 手路由可以接单而 Eval 模型不能：`orchestrator_route` 的 accept 直接调 `engine.decide`，只要强度是 explicit 就不查规则；评估模型那条路先过 `assessmentOutcome`，accept 要求方向已定、至少一条启用规则命中、有 `intent_evidence` | `src/app/tools/main.ts:88` `route`（accept 分支 `:96`）；`src/core/evals.ts:152` 只拦非 explicit；`src/app/assessment.ts:272` `MasterAssessor.decide`；`src/policy.ts:40` `assessmentOutcome` |
| C10 | prepare 命令用 `sh -c` 跑，cwd 是工单目录的父目录，10 分钟超时，失败不自动重试，失败留下的空目录会被删 | `src/executor/dsh.ts:97` `ticketExecution`，`:247` `prepareDirectory`，`:254` `runAsWorker(['sh','-c',command], dirname(directory), …)`，`:28` `PREPARE_TIMEOUT_MS`，`:43` `PrepareFailed` |
| C11 | 执行环境变量由执行器固定 4 个加各启用 Source 的 `environment.values` 拼成，`values` 只拿到 `{deployment, config, trigger}` | `src/app/execution-environment.ts:10` `EXECUTOR_VARIABLES`，`:27` `environmentOf`，`:39` `ticketEnvironment`，`:44` `environmentLines`；`src/sources/kind.ts:25` `EnvironmentInput` |
| C12 | 回复有两条路：worker 报告经 `reportRelay` 直接 relay 到主会话；工单的 ack/answer/result/attention 走 Outbox 到 `kind.channel.send`，没有 channel 时 ack 被跳过、answer 抛 `noChannel` | `src/app/notices.ts:121` `reportRelay`；`src/app/sessions.ts:171` `relay`、`:104` relay handler；`src/core/replies.ts:36` `reply`、`:43` `acknowledgeAccepted`、`:55` `ackNoChannel`、`:85` `noChannel`；`src/app/outbox.ts:27` `send`；`src/sources/registry.ts:95` `send` |
| C13 | 主会话工具拿不到 `receive`，且主会话只保留有限工具加插件自己注册的工具 | `src/app/tools/main.ts:20` `MainToolsHost`，`:155` `mainTools`；`src/app/sessions.ts:263` `tools.restrict` |
| C14 | 提示词按固定顺序拼装，各部分都可用 override 覆盖；内置 Source 技能只有 feishu、github，且 github 技能无条件注册 | `src/app/prompts.ts:14` `TEAM_SECTIONS`，`:24` `PART_KEYS`，`:55` `builtInParts`，`:102` `promptParts`，`:120` `composeSkill`，`:146` `skills`；`src/app/context.ts:14` `sourceSkills` |
| C15 | 面板的 Source 卡片按 `SourceKind.fields` 通用渲染，部署页把 repository、agent、feishu 写死 | `src/app/http.ts` 的 `routes`、`GET state` 与 `stateView`（account 行在 `setupView` 里）；`src/app/views/sources.ts:41` `sourcesStatus`；`src/client/source.tsx:14` `SourceCard`；`src/client/deployment.tsx:65` |
| C16 | 文档与文案的自动检查只覆盖一部分：src 与 tests 的文件表强制一一对应；错误码只查 `USER_ERRORS` 与 `REASONS`，`SETUP_PROBLEMS` 的新码不在其中 | `tests/docs.spec.ts:58`、`:63`；`tests/locales.spec.ts:35`（只遍历 `USER_ERRORS`）、`:40`（只遍历 `REASONS`）；面板的 `problemSetupFix.<place>` 词条没有测试（`src/client/overview.tsx:30`） |
| C17 | bundle 层无条件插入 GitHub Source 插件，它的 `apply` 也无条件注册 kind 并起轮询 | `cordis.patch.yml` 的 insert 列表；`src/sources/github.ts:112` `apply`，`:113` 注册 `githubKind`，`:118` 起 `watch` |
| C18 | GitHub kind 的 `environment.values` 与 `facts` 直接读 `deployment.repository`、`deployment.github.login`、`deployment.github.noreply` | `src/sources/github.ts:100` 至 `:108`；`src/app/execution-environment.ts:31` 与 `:32` 遍历所有启用 kind 求值；`src/app/runtime.ts:100` 至 `:103` 把环境交给 `Prompts`；`src/app/views/settings.ts:36` 调 `kind.facts` |
| C19 | 执行器工具在**构造时**读 GitHub 登录名，`pr_number` 分支在执行时调 `readPull` | `src/app/tools/executor.ts:19` `ExecutorToolsHost.github` 必填，`:82` 描述里用 `host.github.deployment.github.login`，`:88` `readPull(host.github, …)`；`src/app/runtime.ts:124` 每个 worker 都构造，`:162` 起 `toolHost.github` getter |
| C20 | worker 的 git 身份被清空且禁止猜测：`useConfigOnly = true`，`GIT_AUTHOR_*`/`GIT_COMMITTER_*` 全被删除 | `src/infra/environment.ts:56` 清 `GIT_AUTHOR_NAME` 等；`:109` 写 `useConfigOnly = true`；GitHub 模式的作者来源是 `prompts/worker.md:6` 的两个 GitHub 变量 |
| C21 | `SourceRegistry.resolve` 在存储配置缺失或解析失败时回退 `kind.schema.parse({})`，回退失败直接抛 ZodError，绕过 `SetupError` | `src/sources/registry.ts:135` 至 `:136`；调用者 `src/app/http.ts` 的 `GET state` 路由、`src/app/views/sources.ts:50`、`src/app/settings.ts:122`（`view`）与 `:133`（`block`）；`Setup.run` 只接 `SetupError`（`src/app/setup.ts:45` 至 `:50`） |
| C22 | Eval 的仓库读取走 GitHub CLI 与 `github/…` 资源，无 GitHub 账号时不可用 | `src/app/tools/main.ts:209` 至 `:212` `orchestrator_eval_read`；`src/app/assessment.ts:266` `readRepositoryPath`；`src/sources/github-read.ts:48` 至 `:56`；`src/infra/commands.ts:85`；`src/app/resources.ts:54` 与 `:209`；`prompts/admission.md:2` |
| C23 | 保存 Source 配置时的账号校验不分模式：非 feishu block 一律走 `resolveDeployment` | `src/app/settings.ts:167` 调 `checkAccounts`；`src/app/setup.ts:61` 至 `:63` 的实现 |
| C24 | 模型面文案禁用 `topic` 一词（LEGACY 列表），统一用 thread | `tests/model-surface.spec.ts:50` 的 `['topic', /\btopics?\b/i]`，扫描用例在 `:312` 至 `:318` |
| C25 | 无 PR 时 `ready` 报告直接把工单结束为 `completed`，不进入待评审 | `src/core/assignments.ts:128` 至 `:132`；`src/core/tickets.ts:345` `end`；`src/core/stage.ts:15` 的 `person/review` 只在工单未结束时出现 |
| C26 | 工单短名统一过 `WorktreeNameSchema`，接受路径在深处才校验 | `src/app/assessment.ts:19` `WorktreeNameSchema`；`src/app/tools/main.ts:64`（`orchestrator_route` 用它）；`src/executor/dsh.ts:57` 与 `:99` |
| C27 | 面板显示的 setup 修复提示取 `problemSetupFix.<place>`，新增 place 必须补这个词条 | `src/client/overview.tsx:30`；词条在 `src/client/locales.ts` |
| C28 | `machineOf` 的返回被现有测试按四键对象整体比较，多一个键就红 | `src/deployment.ts:38` 至 `:41` `machineOf`；`tests/deployment.spec.ts:45` 至 `:49` 的 `toEqual`（`:62` 的 `toMatchObject` 不受影响） |
| C29 | 面板词条是单一表加二元组，中英缺一侧在类型上就写不出来；现有测试只抓「缺 en」这一侧 | `src/client/locales.ts:8` `TEXT`，`:749` 的 `as const satisfies`，`:751` 的 `zh`/`en` 派生；`tests/locales.spec.ts:9` 至 `:13` |
| C30 | 内置 Source 技能的正文与注册元数据分在两处：正文从 `skill-files.ts` 的 `load` 读，注册时的描述与 `resourceBase` 由 `sessions.ts` 的 bundled 判定给 | `src/app/skill-files.ts:24` `{ feishu, github }`；`src/app/context.ts:14`；`src/app/sessions.ts:320` |
| C31 | `SourceKind.facts` 是同步函数且只拿 `deployment`，配置缺失时拿到 `undefined` | `src/sources/kind.ts:91`；`src/app/views/settings.ts:36` 传 `setup.deployment` |

六组约束直接改写方案形状，单独说清。

C21 决定「hub 不能是必填校验」：面板读接口先于任何配置存在，`{}` 过不了必填就会让 `GET state` 500，操作者没有路径把 hub 写进去。所以 `hub` 给默认空串，空值、非绝对路径、非裸仓、base 缺失这些检查全部挪到 `resolveLocal`，由它抛 `SetupError`（§5.2、§7.3）。

C17 与 C18 决定「GitHub 可选化」的真实边界：改动点在 `github.ts` 的 `environment`/`facts` 与安装侧的 profile 配置，不在 bundle。bundle 不动是硬承诺（§10），但 profile 必须显式禁用那一行插件，插件启动时再用一条断言把「忘了禁用」变成明确的 SetupError（§7.3、§7.6）。

C19 与 C20 决定本地模式的两条启动链断点必须在本版修掉：worker 工具集构造时不再读 GitHub 登录名，提交身份由本地配置给出并注入环境变量。这两条不修，本地模式第一张工单起不来、第一次 commit 失败。

C22 决定 Eval 在本地模式只读线程上下文，不读仓库：隐藏 `file`/`directory` 与 `github/…` 资源，用本地 admission 段替换 `prompts/admission.md`（§5.9、§7.6、§9.1）。

C24 决定工具与返回字段一律叫 `thread`：模型面没有 `topic`，内部 meta 字段改叫 `threadId`，避免以后收紧测试时红（§5.3、§6.1）。

C25 决定本地工单的终止态：无 follows 的 ready 报告结束为 `completed`，插件里没有 review 状态，review 在插件之外由人做（§8.4）。

## 3. 方案总览

### 3.1 与改造图的关系

图里 16 个框的归属全部沿用：红两块（GitHub Source、Setup 的 gh 检查）、橙两块（prepare 取起点、worker 改 commit 并 push 本地分支）、绿三块（主会话 → `orchestrator_request` → 本地 Source、本地 hub、回复 relay 回主会话）、灰五块（Trigger、Gate、Eval、Ticket、DshExecutor）不动。

两处偏离，原因都是代码事实：

**偏离 1：线程不等于主会话。** 图里写「本地 Source 线程 = 这次对话」。但主会话只有一个：`masterId` 由 `src/app/runtime.ts:104` 从 `KV.runtime.masterId` 读出或按 stateDir 生成，`runtime.ts:210` 只为它 `sessions.ensure` 一次，重启后还是同一个 id。把线程 id 定为 `masterId` 会让所有请求落进同一个线程，而 `src/core/intake.ts:38` 把该线程上的每条 Trigger 扇出给所有订阅中的工单，两个不相干的工单会互相收到对方的追问。所以线程改成「这次对话里的一条话题」，决定记在 D1。

**偏离 2：Eval 从默认路径移到分支。** 图里 Trigger → Gate → Eval 串在主路径上。按 C9，Eval 模型那条路在默认 `observe` 模式下不建单，accept 还要求规则命中；本地模式下强行要求规则，等于让操作者的命令先命中一条为主动推断写的规则。默认「投递即接单」，走 `engine.decide` 的 explicit 手路由，和 `orchestrator_route` 同一条路径；`accept:false` 时才回到 Eval（D2）。Gate 仍在路径上，Eval 仍在代码里。

**一处措辞要精确**：图里 Setup 的「gh 账号 + 仓库写权限」标为拆掉。实际是按 mode 分支：GitHub 模式保留原检查一字不改，本地模式换成 hub 检查。

### 3.2 数据流与数据归属

| 数据 | 产生者 | 存放 | 谁读 | 何时释放 |
| --- | --- | --- | --- | --- |
| 操作者原话 | 操作者 | `orchestrator_request` 参数，随即成为 `trigger.text` | 主会话工具结果、工单、面板线索页 | 现状没有清理逻辑，跟随 `stateDir` 下 SQLite 的寿命（`src/app/store.ts` 无 TTL 相关代码） |
| Trigger | 本地 Source 构造 | `trigger` 表，线程关联在 `trigger_thread` 表（`src/app/store.ts:129`） | `Intake`、Gate、Eval、执行器、面板 | 同上，不删 |
| Thread | `Intake.receive` | `thread` 表，`src/core/model.ts:157` | 扇出、订阅、面板 | 同上 |
| Decision | `Evals` | `decision` 表 | 面板、重新评估判断 | 同上 |
| Ticket | `Tickets.create` | `ticket` 表 | 执行器、面板、主会话卡片 | 结束后仍保留（面板可查） |
| Assignment | `Tickets.newAssignment` | 记在 ticket 内 | 执行器 | 工单结束 |
| 提交身份 | 本地 Source 配置 | 环境变量，不进数据库 | worker 的 git 与提示词 | 每次工单启动重新注入 |
| 工单目录 | prepare 命令 | `executionRoot`（`src/app/execution-environment.ts:18`），默认 `<stateDir>/work` | worker Session | prepare 失败留下的空目录会被删（`src/executor/dsh.ts:257`）；成功的目录一直留 |
| `ticket/<name>` 分支 | worker | `<hub>/refs/heads/ticket/` | 人 review | 人不删就不删，插件不清理 |
| 回执 receipt | Outbox | `outbox` 表，`pending/sent/dropped` | 面板、`orchestrator_reply` 的状态查询 | 不删 |
| worker Session | `Sessions`/`DshExecutor` | DSH 会话存储，id 为 `worker-<ticketId>` | 执行器、面板 | 工单结束不删，可被再次唤醒 |

这张表里没有任何一项会随 hub 分支被推到上游。请求原文、线程、工单都在 `<stateDir>` 里；进上游的只有 worker 提交的代码本身。

### 3.3 模块划分

新增 29 个文件（5 个源文件、14 个提示词与技能、9 个测试、1 个夹具），改 39 个既有文件（24 个源文件、2 个提示词与技能、1 个示例、7 个测试文件与夹具、4 份文档，加本设计文档）。完整清单在第 18 节。

```
入口             src/app/tools/main.ts        新增 orchestrator_request；eval 读取按 mode 收窄
                 src/app/local.ts              LocalRequests：校验 + 造 Trigger + 投递 + 可选接单
Source           src/sources/local.ts          kind、Trigger 构造、scope、policy、environment
                 src/sources/local-channel.ts  Channel：投递到主会话
本地 git 前端    src/infra/local-git.ts        hub 校验、分支名、review 命令、base 同步命令（第 14 节）
部署             src/deployment.ts             mode、单一 Deployment、LocalHub、LocalConfigSchema、resolveLocal、githubDeployment()
                 src/index.ts                  读 config.mode 传给 Runtime（Machine 不加字段）
                 src/setup.ts                  本地模式错误码与 place
                 src/app/setup.ts              按 mode 分派 resolve 与 checkAccounts
                 src/sources/registry.ts       构造参数加可选 guard；register 前置守卫
                 src/infra/environment.ts      按 mode 写/校验 worker git 环境
                 src/sources/github.ts         environment/facts 按 mode 收窄；十处读取走 githubDeployment()
                 src/sources/github-pull.ts    三个签名改成 GithubDeployment
                 src/infra/commands.ts         repository getter 走 githubDeployment()
执行             src/app/tools/executor.ts     pr_number 与 GitHub 依赖按 mode 中性化
                 src/app/assessment.ts         EvalReadSchema 按 mode 出变体
                 src/executor/dsh.ts           恢复与重试文案去掉 PR 依赖
提示词           src/app/context-local.ts      本地角色段的加载
                 src/app/prompts.ts            mode 贯穿 builtInParts/promptParts/composePrompt；current() 走 defaults()；defaults()/parts()
                 src/app/context.ts            只加 sourceSkills 的 local 键
                 src/app/skill-files.ts        本地技能正文（load('local')）
                 src/app/sessions.ts           bundled 判定包含 local
                 prompts/*-local.md            12 个本地段落（handoff 按角色分两份）
                 prompts/cli-github.md         从 cli.md 拆出的 gh 用法
                 skills/dsh-superagent-local   本地技能
面板             src/app/http.ts               stateView 增加 mode 与 hub 事实；提示词页读宿主方法
                 src/app/resources.ts          github 资源按 mode 隐藏；prompts 资源走宿主方法
                 src/client/deployment.tsx     本地模式显示 hub/upstream
                 src/client/locales.ts         新增词条（含 problemSetupFix.local）
文档             docs/003、004、006、007       执行、部署、模块与测试表
```

## 4. 入口的两种做法

### 4.1 做法 A：主会话工具 + 本地 Source（选它）

主会话模型调 `orchestrator_request`，工具在同一个同步调用里造 Trigger、投进 `Intake`，默认再接单。Trigger 的 `source` 是 `local`，走本地 Source 的 scope 与 policy，因此和 GitHub 请求共用同一套 Gate、Ticket、Executor 代码。

代价：

- 必须有主会话在线。操作者关掉 DSH 或模型不可用时无法投递。
- 请求内容经过一次模型转述。工具参数是模型填的，不是操作者的键盘输入；防伪造靠工具不接受 `actor`、`human`、`addressed` 三个字段，由 Source 盖章（§5.3）。
- 多一次工具调用的延迟，但没有第二个模型判断。

适合：单人在自己机器上驱动 agent 干活，正是这次的目标场景。

### 4.2 做法 B：目录投递 / CLI Source（第一版不实现）

磁盘上放一个 inbox 目录，操作者或脚本写一个 JSON 文件（`{request, thread?, base?, note?}`），一个轮询 Source 读目录、造同样的 Trigger、投进 `Intake`；CLI 只是往这个目录写文件的壳。

代价：

- 需要新的后台循环与新的读取游标，等于再写一个 Source，测试面翻倍。
- 回复没有天然去处。按 C7，Channel 只拿到 `commands`，没有主会话入口；目录 Source 的回执只能落回文件或标准输出，操作者要自己 tail。想让它也回主会话，就得把 §5.5 的投递依赖做成可注入的服务，而不是绑在本地 kind 上。
- 请求不经过模型转述，字面保真；但也没有模型帮忙补上下文、定 `worktree_name`、判断是不是追问。

适合：脚本化批量投递、无人值守。与目标场景（人对着主会话说话）不同，所以第一版不做。

### 4.3 比较

| 维度 | A：主会话工具 + 本地 Source | B：目录/CLI Source |
| --- | --- | --- |
| 触发者 | 主会话模型（操作者在场） | 任意写文件的进程 |
| 请求保真 | 经过一次模型转述 | 原文 |
| 追问怎么接 | 模型带 `thread` 参数 | 文件里要自己写线程 |
| 回复去处 | 主会话（现成 relay） | 文件或 stdout（额外实现） |
| 需要的后台循环 | 无 | 有，且要游标与失败重试 |
| 测试面 | 工具 + Source + 集成 | 再加轮询与文件协议 |
| 第一版代价 | 小 | 大 |

选 A。理由是目标场景里操作者一定在主会话里，而 B 唯一多出来的「原文保真」可以用工具参数约束部分弥补：工具描述要求原话照抄，测试锁住空串与超长，`trigger.text` 从参数直接落库，不经过二次摘要。

B 在两种情况下更合适，出现这两种情况再回头做：一是要接 CI 或脚本批量提交任务，二是操作者希望脱离 DSH 投递。除此之外不要为了「入口多」而做 B。

### 4.4 为 B 预留的接口

B 只需要三样东西，A 的实现把它们拆干净就能复用：

1. `localTrigger(input, config)`：纯函数，输入是请求与配置，输出 Trigger。目录 Source 与 CLI 都调它。
2. `Engine.receive(trigger)`：公开命令（`src/core/engine.ts:48`），`SourceContext.receive` 已经把它暴露给任何 Source（`src/app/source-context.ts:26`）。
3. 线程与回复：线程键由线程名决定，与投递方式无关；回复若要走主会话，需要 §5.5 那个投递依赖，做成可注入函数。

不做的事：第一版不建 inbox 目录、不加轮询配置、不进 `cordis.patch.yml`。避免留下一个「看起来能用、其实没人测」的入口。

### 4.5 不建议的第三种做法

绕过 Trigger 与 Gate，工具直接调 `Tickets.create` 建单。省掉一次 Gate 与一条 Trigger 记录，代价是授权审计断掉：面板看不到这条请求为什么被接，`Mandate.basis` 没有依据，`revalidate` 无法在恢复时复核。不采用。

## 5. 本地 Source 设计

### 5.1 注册位置与构造方式

本地 kind 由 `Runtime` 在本地模式下构造并注册，不写成独立的 Cordis 插件。两个原因：

- Channel 要把回执投到主会话，而 `SourceChannel.send` 只拿到 `commands`（C7）。构造 kind 时把 `Sessions.relay` 注入进去，是改动最小的做法。
- 只在本地模式注册，GitHub 模式下 `SourceRegistry.instances()`（`src/sources/registry.ts:45`）里没有这个 kind，全新安装的面板不会多出一张卡片。

代价：本地 Source 与 github、feishu 的写法不一致（它们是插件文件加 `apply`）。`cordis.patch.yml`、`package.json` 的 `exports`、`tsdown.config.ts` 的 entry 都不用动，这是选这个方式换来的好处。将来若做目录 Source，再把它提升为插件，那时 `SourceContext` 需要补一个投递方法（§5.5 末尾）。

注册时机：`Runtime.initialize()` 里、注册 HTTP 路由之前（`GET sources` 会读 `sources.instances()`），加一句 `sources.register(createLocalKind(host))`，`host` 里带 `relay`、`readThread`、`masterId`。

### 5.2 配置项

配置放在本地 Source 实例上（`settings.sources.local.config`），与「GitHub 仓库写在 GitHub Source 上」一致，面板可改，改完按 `SETUP_FIELDS` 触发重启（`src/app/setup.ts` 的 `setupChanged`）。

```ts
// src/deployment.ts
export const LocalConfigSchema = z.object({
  hub: z.string().trim().default(''),          // 空值合法，校验在 resolveLocal
  upstream: z.string().trim().default(''),     // 只做展示与操作步骤，插件不写它（D3）
  base: z.string().trim().default('main'),
  branchPrefix: z.string().trim().regex(/^[A-Za-z0-9._/-]+$/).default('ticket/'),
  operator: z.string().trim().default(''),     // 空则用 OS 用户名
  authorName: z.string().trim().default(''),   // 空则用 operator
  authorEmail: z.string().trim().default(''),  // 空则用 <operator>@localhost
}).strict()
```

| 键 | 含义 | 默认 | 谁用 |
| --- | --- | --- | --- |
| `hub` | 裸仓绝对路径 | 空 | `resolveLocal` 校验、prepare 模板、环境变量 |
| `upstream` | 上游远端地址 | 空 | 只写进环境变量与面板，供人手动 push；插件没有代码路径读它做写入 |
| `base` | 起点分支 | `main` | 校验存在性、prepare 模板、环境变量 |
| `branchPrefix` | 工单分支前缀 | `ticket/` | 提示词、review 命令、环境变量 |
| `operator` | 操作者 id，写进 Trigger 的 `actor.id` | 空时取 OS 用户名 | Trigger 构造、Gate 的允许名单匹配 |
| `authorName` | worker 提交的作者名 | 空时取 `operator` | `worker-gitconfig` 的 `[user] name`、环境变量 |
| `authorEmail` | worker 提交的作者邮箱 | 空时取 `<operator>@localhost` | `worker-gitconfig` 的 `[user] email`、环境变量 |

`hub` 为什么给默认空串而不是必填：`SourceRegistry.resolve` 在存储配置缺失时会回退 `kind.schema.parse({})`（C21），必填字段会让这次回退抛 ZodError，`GET state`、`GET sources`、`Settings.view/block` 全部 500，操作者没有路径把 hub 写进去。空串是唯一能让面板先起来的写法。空值、非绝对路径、非裸仓、base 缺失这些检查全部在 `resolveLocal` 里抛 `SetupError`（§7.3）。

`SETUP_FIELDS` 增加一项 `local: Object.keys(LocalConfigSchema.shape)`（`src/deployment.ts:51`），改动这个 Source 的配置会自动走重启。

`facts` 给面板读，只能读配置完成后的值。C31 的接口是同步函数、只拿 `deployment`，配置缺失时是 `undefined`，所以不在卡片上承诺「配置前显示 hub 是否存在」；配置前的状态由 Setup 问题与部署页承担（§7.7、§7.8）。本地模式在 7 个可编辑字段之后追加 4 个 `fact` 型 `FieldSpec`，键名固定为：`localHub`（hub 路径）、`localBase`（base 与它解析时的短 sha，形如 `main @ 1a2b3c4`，`LocalHub.baseSha` 由 `resolveLocal` 用 `LocalGit.inspect()` 填入）、`localOperator`（操作者）、`localUpstream`（已填时显示原值，未填显示「未填 / not set」）。`facts()` 返回同样四个键，与字段一一对应。`FieldSpec` 的 `fact` 类型已经支持（`src/sources/kind.ts:16`）。

### 5.3 Trigger 映射

```ts
// src/sources/local.ts
export const SOURCE = 'local'
export interface LocalRequest {
  request: string        // 操作者原话
  thread?: string        // 续接已有线程时给全键 'local:<slug>'
  conversation: string   // 主会话 id，来自 masterId
  note?: string
  base?: string
}
export function localThreadKey(input: LocalRequest): string                 // 'local:<slug>'
export function localTrigger(input: LocalRequest, config: LocalConfig, operator: string): Trigger
```

映射规则：

- `id`：`key('local', conversation, threadSlug, sha256(request + note + base).slice(0, 16))`。同一会话里同一段话重复投递得到同一个 id，`src/core/intake.ts:23` 的 `triggers.get(trigger.id)` 直接判重。
- `source`：固定 `'local'`。
- `threads`：`[{ source: 'local', id: slug }]`，只有一条，`threads[0]` 是主线程（`src/core/model.ts:26` 注释）。
- `actor`：`{ source: 'local', id: operator }`。宿主盖章，模型不能指定。
- `human`：固定 `true`。
- `addressed`：固定 `'direct'`。这是让 Gate 给 explicit 的必要条件（`src/policy.ts:197`），含义上也是直接对 agent 说话。
- `at`：投递时刻。
- `text`：`request` 原文，不加摘要。
- `channel`：`{ source: 'local', thread: 'local:<slug>', address: { conversation, thread: 'local:<slug>' } }`。
- `url`：不设，本地没有对外链接。
- `meta`：`{ threadId: slug, conversation, base }`。字段叫 `threadId` 而不是 `topic`：模型面禁用 `topic`（C24），内部字段跟着统一，省得两套词。

三个字段（`actor`、`human`、`addressed`）**不接受工具参数**。工具只传 `request`、`thread`、`note`、`base`、`title`、`worktree_name`。

### 5.4 Thread：线程是话题

线程键 `local:<slug>`。`slug` 的来源按顺序：

1. 工具参数里带了 `thread`（模型上一轮从工具结果里拿到的全键）→ 去掉前缀直接续接。
2. 没带 → 新话题，`slug = sha256(conversation + request).slice(0, 8)`，形如 `local:e3f19a2b`。

为什么不用自增序号或随机 id：工具调用可能被重试（模型重试、进程重启、网络抖动），随机 id 会让重试变成第二条工单。用内容摘要做 slug，重试得到同一个线程、同一个 Trigger id，`Intake` 直接判重。

代价写清：同一会话里把同一段话再发一次，会被判为重复，返回既有工单而不是新建。真要重开一个同类任务，操作者加一句限定语（内容变了，摘要就变了），或者模型显式带一个新 `thread`。

Thread 的展示信息用 `ctx.threads.describe(key, { label, facts })` 写入（`src/sources/host.ts:29` `ThreadDescription`）。`facts` 必须符合 `Record<string, ThreadFact>`，每个值是 `{ value }` 而不是裸字符串（`src/core/model.ts:186`）：

```ts
facts: {
  conversation: { value: masterId },
  base: { value: config.base },
}
```

`label` 取操作者原话首行截断。面板的线索页（`src/app/views/records.ts:138`）直接显示 label 与 facts，不需要改面板。

### 5.5 Channel

Channel 地址是 `{ source: 'local', thread: 'local:<slug>', address: { conversation, thread: 'local:<slug>' } }`。

`send` 的行为：把 `message.text` 经 `Sessions.relay(message.id, text)` 投给主会话。relay 是 durable effect（`src/app/effects.ts` 的 `relay` 类型，`src/app/sessions.ts:104` 的 handler 以 `steer` 模式投递），同一 key 重复入队会被合并，所以重试安全。返回 `'sent'` 的含义是「已进入 relay 队列」，不是「主会话已经读过」。这与 GitHub Channel 的「评论已发出」不同，面板上回执会显示 sent，需要在部署文档里说明这层差别。

`link` 返回空 URL 加中文标签 `本地对话`。面板路由存在 `sessionStorage`（`src/client/route.ts` 的 `ROUTE_KEY`），没有可拼的深链，所以这里只给标签。

为什么不用「本地 kind 不带 Channel、只靠 worker 报告 relay」这个更省事的版本：worker 的 `orchestrator_ack` 会因为没有 channel 直接失败（`src/core/replies.ts:55` `ackNoChannel`），追问场景里 worker 想回一句「收到」都做不到；`orchestrator_reply` 的 result 分支也会抛 `noChannel`（`src/core/replies.ts:85`）。带 Channel 的代价是多一份投递实现与一个「sent 的真实含义」的解释，收益是 worker 侧工具不用改。

注入方式：本地 kind 是 `createLocalKind(host)` 返回的对象，`host.relay(requestId, text)` 由 `Runtime` 绑到 `sessions.relay`。若将来要让目录 Source 也回主会话，就把 `relay` 提升成 `SourceContext` 的正式方法；第一版不上，因为那等于给每个 Source 插件开一个「能往主会话里说话」的口子，而目前只有本地模式需要。

### 5.6 scope

```ts
scope: () => ({ listened: true, observed: false })
```

理由：本地 Source 的 Trigger 只由自己的工具产生，没有外部消息流，监听范围没有意义。`observed: false` 表示它不接收「没点名 agent 的消息」，这与事实一致。

不实现按线程过滤。如果将来目录 Source 接入，再考虑按 `meta` 区分。

### 5.7 policy

```ts
policy: {
  schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().optional() }).strict()).default([]) }).strict(),
  fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的本机用户', en: 'Local users who may originate work' }, columns: [...] }],
  explicit: { zh: '操作者本人在主会话里直接提出', en: 'The operator asks in the main conversation' },
  unnamed: { person: { zh: '本机用户', en: 'Local user' }, bot: { zh: '本机进程', en: 'Local process' } },
}
```

Gate 的走向（`src/policy.ts:191`）：`allowed` 命中且 `addressed: 'direct'` → `strength: 'explicit'`，`basis.via = 'addressed'`。没命中时 Gate 返回不可受理，引擎侧的路径是 `UserError('notAdmissible')` 带 reason（`src/core/evals.ts:274` 附近），其中 `not_a_member` 只是 **reason code**（`src/policy.ts:210`），不是 `UserError` 的 code（C9、P2-2）。

工具怎么把这件事说人话：`LocalRequests.submit` 捕获 `UserError` 且 code 为 `notAdmissible` 时，读 `reason` 里的 `not_a_member`，自己补上本机用户名拼成一句「先把 <用户名> 加到本地 Source 的允许名单」，原样返回。不新增 `USER_ERRORS` 码，也就没有新的词条负担。

**不自动把操作者写进允许名单。** 现有设计的底线是「宿主执行允许名单，任何消息都不能改它」（`docs/002-authorization.md`），首启静默授权会破坏这条。面板的 Source 卡片已经把用户名作为 fact 显示，复制一次即可。

### 5.8 environment

新增 6 个变量，由本地 kind 的 `environment.values` 返回（C11 的入参只够算这 6 个）：

| 变量 | 值 | 谁读 |
| --- | --- | --- |
| `DSH_SUPERAGENT_LOCAL_HUB` | `config.hub` | prepare 命令、提示词 |
| `DSH_SUPERAGENT_LOCAL_UPSTREAM` | `config.upstream`，空则空串 | 提示词（告诉 worker 不要推它） |
| `DSH_SUPERAGENT_LOCAL_BASE` | `config.base` 或 trigger 覆盖 | prepare 命令 |
| `DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX` | `config.branchPrefix` | 提示词（分支名规则） |
| `DSH_SUPERAGENT_LOCAL_AUTHOR_NAME` | `config.authorName`，空则 `operator` | 提示词、worker 报告 |
| `DSH_SUPERAGENT_LOCAL_AUTHOR_EMAIL` | `config.authorEmail`，空则 `<operator>@localhost` | 提示词、worker 报告 |

分支名不能在 `values` 里算：`EnvironmentInput` 只有 `{deployment, config, trigger}`（`src/sources/kind.ts:25`），没有 ticket，而分支名要用工单短名，短名在接单时由 `ticketExecution` 定（`src/executor/dsh.ts:97`）。规则写进提示词与 prepare 模板：分支 = `<branchPrefix><$DSH_SUPERAGENT_NAME>`，`DSH_SUPERAGENT_NAME` 是执行器本来就提供的变量（`src/app/execution-environment.ts:12`）。

变量名避开 `TOKEN`、`SECRET`、`KEY`，因为 worker 子进程经 DSH subprocess 启动时会剥离凭证形状的变量（`src/infra/environment.ts:127` 的注释）。

作者变量是提交身份的一半来源，另一半是 `worker-gitconfig` 的 `[user]` 段（§7.4）。两处都从同一份配置取值，测试断言两者一致（§11.2）。

### 5.9 threadContext

实现它，数据来自 `store.read`：`root` 用基线已有的 `firstTrigger`（`src/app/store-read.ts:50`，返回线程最早一条 Trigger），`thread` 用 `threadTriggers` 按游标返回该线程的 Trigger 列表（每条把 `text` 当消息正文，id 用 trigger id），`parent` 返回空。

代价：`TriggerContext.read` 的入参只有 `commands`（`src/sources/kind.ts:69`），拿不到 store，所以本地 kind 是 `createLocalKind(host)` 时把 `readThread` 注入进去。和第 5.5 节同一个原因：本地 kind 需要宿主注入能力。

不做 `images`：本地请求没有图片。

仓库读取在本地模式关闭，不在这里实现（C22）：`orchestrator_eval_read` 的 `file`/`directory` 在本地模式下从 schema 里去掉，`github/…` 资源不注册，评估提示词换成 admission-local（§9.1）。代价：`accept:false` 时评估器只能看线程上下文，看不到代码。这是有意的，理由与取舍写在 §17.2。

### 5.10 线程恢复与重启

三种「恢复」：

**同进程的追问**：操作者接着说「顺便把配色也改了」，模型带同一 `thread` 调 `orchestrator_request`。新 Trigger 落进同一线程，`src/core/intake.ts:38` 把它扇出给该线程订阅中的工单；`followupOwners` 认出工单（`src/core/model.ts:75`），于是 `intake.ts:58` 不把它送去 Eval，由该工单的 worker 决定。已结束但不是人手动停止的工单会被唤醒继续（`src/core/intake.ts:43` 的 `resumes`）。

**进程重启**：Trigger、Thread、Ticket 都在 SQLite，重启后仍在。重试同一个 `orchestrator_request` 会因 Trigger id 相同被判重；已经接单的返回既有工单（`src/core/evals.ts:145` 的 `earlier` 分支）。正在跑的工单由 `src/app/runtime.ts:214` 的 `executor.resume()` 重新拉起。回执 relay 是 durable effect，重启后继续投递。

**工具调用在接单后失败**：`orchestrator_request` 的「投递」与「接单」是两个引擎命令。若投递成功、接单失败（例如允许名单在上一次调用后被改），Trigger 留在库里，状态是待评估；模型可以再调 `orchestrator_route` 接单，或让 Eval 处理（需要 `eval.mode: auto` 且有规则命中）。工具返回里写明这一点，不假装原子。

**工单结束时的停止**：0.2.2 的 `interrupt` 只取消当前 turn，不释放会话。工单结束时，执行器按 `listDescendants` 找出还活着的子孙子代理，逐个 `interrupt` 它们当前的 turn，再按各自子会话的 id 杀掉它们名下的 shell 作业，最后用 `waitForTreeWork` 等整棵树安静；在停止开始前已经结束的子孙算成功。子代理的 Activation 保留，可以复用；worker Session 不关，仍然对新子代理开放。这与「释放子代理」的旧说法不同：现在没有释放这一步。

## 6. orchestrator_request 工具

### 6.1 签名

```ts
// src/app/tools/main.ts 里注册
tool({
  name: 'orchestrator_request',
  description: 'Record the operator\'s request from this conversation as local work and, by default, start its ticket. Pass the operator\'s words as written; carry the returned thread to continue the same thread. Never invent a sender, a human flag, or approval.',
  schema: z.object({
    request: z.string().trim().min(1).describe('The operator\'s request, verbatim, in their language. Do not summarize or add requirements.'),
    thread: z.string().trim().regex(/^local:[A-Za-z0-9._-]{1,64}$/).optional()
      .describe('The thread returned by an earlier orchestrator_request, to continue that thread.'),
    title: z.string().trim().max(200).optional().describe('A short label for the ticket and the panel; defaults to the first line of the request.'),
    worktree_name: WorktreeNameSchema.optional()
      .describe('1-4 lowercase English words in kebab-case for the directory and branch; omit to let the host derive one from the request digest.'),
    base: z.string().trim().optional().describe('The branch in the local hub to start from; defaults to the hub\'s configured base branch.'),
    note: z.string().trim().max(300).optional().describe('Routing background or an explicit human constraint, not implementation instructions.'),
    accept: z.boolean().default(true).describe('true starts the ticket now; false only records the request for Eval or a later orchestrator_route.'),
  }).strict(),
  execute: async args => host.local.submit(args),
})
```

两处与 v1 的差别，都来自评审：

- `worktree_name` 复用 `WorktreeNameSchema`（`src/app/assessment.ts:19`），与 `orchestrator_route`（`src/app/tools/main.ts:64`）和 `ticketWorktreeName`（`src/executor/dsh.ts:57`）同一套校验。非法值在工具边界就被拒，不会在接单深处抛 zod（C26、P2-4）。
- 模型可见字段叫 `thread` 不叫 `topic`（C24、P2-5）。`thread` 必须带 `local:` 前缀，与工具返回值同形，模型照抄即可。

返回：

```ts
interface LocalRequestResult {
  trigger_id: string
  thread: string                                   // 'local:<slug>'，追问时原样带回
  state: 'accepted' | 'delivered' | 'queued' | 'duplicate' | 'refused'
  decision?: 'accept'
  ticket?: TicketCard                              // 接了单就有
  reason: string                                   // 人话
}
```

`'refused'` 的含义：请求已经记录（Trigger 已入库），但没接单，因为操作者不在本地 Source 的允许名单里。这时去面板把 `operator` 加进允许名单，再用 `orchestrator_route` accept 这条已记录的 Trigger；不要重发同一个 `orchestrator_request` 调用，它只会返回同一条重复记录。

### 6.2 行为

一次调用按顺序做 5 步。

1. **前置检查**。`host.local` 在 GitHub 模式下不存在，工具根本不会被注册（§6.6）。本地模式下若 `setup.configured()` 为 false，直接抛普通 `Error`，消息说明本地部署尚未配置完成，不排队。原因见 C4：Setup 没通过时 `passes` 与 `effects` 都不跑，排进去也不会被执行。用普通 `Error` 而不是新增 `UserError` 码，是为了守住 `src/core/*` 零改动（§18）。
2. **构造 Trigger**。按 §5.3 的映射，`operator` 从配置或 OS 用户名取，`thread` 缺省时按内容摘要生成 slug，`worktree_name` 缺省时用 `ticket-<8 位摘要>`（满足 `WorktreeNameSchema` 的 `[a-z]+(-[a-z0-9]+){0,3}`）。
3. **投递**。`passes.receive(trigger)`（等价 `Engine.receive`），返回 `'duplicate'` 时不再往下走：若已有工单认领这条 Trigger，返回被认领的那张工单；否则返回既有 decision 对应的工单。
4. **判是否追问**。投递后立刻读该 Trigger 的 disposition：`followupOwners(trigger, store)` 非空说明已有工单认领它（`src/core/model.ts:75`）。这时不接单，返回 `state: 'delivered'` 与认领它的工单（含工单卡片）；重复调用走上一步的 duplicate，同样返回被认领的工单。依据是 `src/core/evals.ts:148` 的 `leftToWorkers`：工单认领的追问只有它的 worker 能判，主会话去 accept 会被 `workerDecides` 拒绝（`src/core/part.ts:34`）。
5. **接单**（`accept: true` 且不是追问，即 D2 的默认）。`engine.decide(triggerId, { kind: 'accept', title, scope: title, reason: { code: 'explicitRouted' }, name, note })`，与 `orchestrator_route` 的 accept 完全同形（`src/app/tools/main.ts:88`，accept 分支 `:96`）。`scope` 取 `title`，与现有手路由一致。`explicitRouted` 这个 reason 码已经存在，不需要新增。若抛 `notAdmissible` 且 reason 是 `not_a_member`，返回 `state: 'refused'` 的结果而不是异常：请求已记录，按 §6.1 写明的处理去面板补人、再用 `orchestrator_route` 接这条 Trigger。

为什么不传 `acknowledgement`：本地模式下工具的返回就是回执，再往主会话发一条「收到」是重复噪音。Channel 留给 result/answer 与追问场景的 ack。

`receive` 与 `decide` 都在主会话的 `quietly` 作用域里执行，与主会话其他工具一致：模型自己提交的请求不会以 `follow_up` relay 或 notice 的形式反向通知主会话，工具返回就是回执。

### 6.3 幂等

幂等键是 Trigger id，来自 `conversation + thread slug + 请求内容摘要`。四种重复情形：

| 情形 | 结果 |
| --- | --- |
| 模型重试同一次调用（参数完全相同） | `duplicate`，返回既有工单或既有决策 |
| 进程重启后再调 | 同上，数据在 SQLite |
| 同一线程追加新内容 | 新 Trigger，`delivered`，扇出给已有工单 |
| 同一线程重复完全相同的请求 | `duplicate`，不新建工单；要重开就改一个字或带新 `thread` |

`Intake` 的判重发生在 `src/core/intake.ts:23`，早于 Gate，因此重复调用不会产生第二条 Decision。

### 6.4 与 orchestrator_route 的关系

同一个引擎命令，分工不同：

- `orchestrator_request` 负责「造一条合法的本地 Trigger 并投递」，只有本地模式有。它多出来的唯一动作是默认的那次 accept（D2）。
- `orchestrator_route` 不变，继续负责「对已经存在的候选做 accept/attach/ignore/stop」，包括本地模式下 `accept:false` 之后的接单、把本地追问 attach 到别的工单、停单。

两条路都走 `engine.decide`，因此授权判定、Decision 记录、Mandate 生成、面板显示完全一致。测试锁住这一点：同一条请求经 `orchestrator_request` 与经「投递 + `orchestrator_route` accept」产生的 Decision 字段相同。

### 6.5 失败与拒绝

| 情形 | 工具返回或异常 | 模型该做什么 |
| --- | --- | --- |
| 不是本地模式 | 工具不存在 | 无（提示词不教它调） |
| Setup 未完成 | 普通 `Error`，消息说明配置未完成 | 告诉操作者去面板看部署页 |
| 操作者不在允许名单 | `UserError('notAdmissible')`，工具把 reason 译成「先把 <用户名> 加到允许名单」 | 照做，不重试同一调用 |
| `request` 为空或超长、`thread` 不合形 | zod 校验失败 | 让操作者重说，或去掉 `thread` 开新线程 |
| 已有工单认领 | `state: 'delivered'` | 无需接单；可以补一条 `orchestrator_ticket_note` |
| 引擎拒绝接单（`workerDecides` 等） | `UserError` 原样带 code | 原样报给操作者，不重试同一调用 |

`notAdmissible` 已有，不新增 `USER_ERRORS` 码，所以 `src/core/errors.ts` 与 `tests/locales.spec.ts` 的错误码表都不用动（P2-2、§18）。

### 6.6 注册与主会话可见性

`mainTools(host, agent)` 增加一项，`MainToolsHost`（`src/app/tools/main.ts:20`）增加 `local?: Pick<LocalRequests, 'submit'>`。`Runtime` 在本地模式下构造 `LocalRequests` 并传进 `toolHost`；GitHub 模式下不传，工具不注册。主会话的工具白名单（`src/app/sessions.ts:263`）不需要改，因为白名单管的是从 profile 继承的工具，插件自己注册的工具不受它限制。

## 7. Setup 与 deployment 解耦

### 7.1 模式开关

`Config` 增加 `mode`：

```ts
// src/deployment.ts:15
mode: s.union(['github', 'local']).default('github')
  .description('Which deployment checks and Sources this installation runs: github (default) or local.')
```

`machineOf` 不改：C28 的现有测试按四键对象整体比较，`Machine` 加字段就会红。模式由 `src/index.ts` 从插件配置读出，作为 `Runtime` 的构造参数传下去（带默认值 `'github'`，`tests/runtime.spec.ts` 与 `tests/fixtures/host.ts` 的现有 3 参构造不用改），再交给 `Setup`（`SetupHost.mode`）；`machineOf` 仍返回原来四个键（R2 P1-4 选这条路，代价是多传一层参数，换来 `tests/deployment.spec.ts` 一行不改）。不加 `.volatile()`，因为它是启动期事实，改变要重启，与 `stateDir` 同类。

为什么不放设置块：模型能通过 `orchestrator_settings_save` 写设置块，而模式决定了要不要检查 GitHub 授权；让模型有一次机会把部署切到「不检查」，是把安全边界交给提示词。插件配置在工具面之外，模型碰不到。

代价：切换模式要改 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 里 `dsh-superagent` 的 `config`，不能在面板上点。对一次性选择可以接受；如果以后要频繁切换，再考虑面板里加一个只能由人操作的开关。

### 7.2 Deployment 类型

保留**单一 `Deployment` 接口**，GitHub 专属字段改为可选，再用收窄类型与一个辅助函数给 GitHub 代码用：

```ts
// src/deployment.ts
export interface GithubAccount { cli: string; login: string; noreply: string }
export interface LocalHub {
  hub: string; upstream: string; base: string; branchPrefix: string
  operator: string; authorName: string; authorEmail: string
  baseSha: string                       // resolveLocal 用 LocalGit.inspect() 填入
}
export interface Deployment extends Machine {
  mode: DeploymentMode
  feishu?: FeishuBot
  repository?: string                  // 仅 GitHub 模式有值
  github?: GithubAccount               // 仅 GitHub 模式有值
  local?: LocalHub                     // 仅本地模式有值
}
export type GithubDeployment = Deployment & { mode: 'github'; repository: string; github: GithubAccount }
export type LocalDeployment = Deployment & { mode: 'local'; local: LocalHub }
/** GitHub 专用代码的入口：本地模式或字段缺失时抛错，不在读处散落断言 */
export function githubDeployment(deployment: Deployment): GithubDeployment
```

为什么不用「`GithubDeployment | LocalDeployment` 联合类型」（R2 P0-1 的另一条路）：联合类型会让 `keyof` 取两边交集，`Pick<Deployment, 'repository' | 'feishu'>`（`src/sources/kind.ts:44` 的 `ChannelLinks`）要改成显式的 `{ repository?: string; feishu?: FeishuBot }`，`src/sources/host.ts:32` 的 `SourceContext.deployment: Deployment` 也会把联合类型传给 GitHub 插件的所有读函数。两方案在 `commands.ts`、`github.ts`、`github-pull.ts` 上的改动量相同：这三个文件在单一接口方案下本来就要改（§7.6、§18）。真正的边际增量是 `kind.ts` 一处，以及要作废 `kind.ts` 的零改动承诺。`kind.ts` 是 Source 的插件接口定义，GitHub 与 Feishu 两个插件都读它，上游改它的概率高于三个 hub 内部文件，所以选单一接口方案，把这处改动留在 `githubDeployment()` 的调用侧。

代价写清：可选字段下每个 GitHub 读取点都要显式收窄，写不出收窄就是 `strict: true` 下的编译错误（例如 `src/infra/commands.ts:76`、`:85` 直接读 `deployment.github.cli`），所以编译器仍然会指出漏改；`githubDeployment()` 的作用是给出统一的错误文案与本地模式的明确拒绝，而不是代替编译器发现漏改。

**待实施首日验证**：本节关于「联合类型会让 `Pick` 与属性访问报错」的定性依赖 TypeScript 对 `keyof (A | B)` 取交集、`Pick` 的 `K extends keyof T` 约束这两条规则；本次评审没有跑编译器（仓库未装依赖），所以这条写成待验证，实施第一天跑一次 `pnpm typecheck` 确认。即使这条规则的实际表现不同，本设计选单一接口的理由（rebase 面与零改动承诺）不变。

`GithubAccountsSchema`（`src/deployment.ts:45`）与 `FeishuBotSchema` 不变。一条硬约束：**`resolveDeployment` 的签名保持不变**，仍是 `(machine, config, probe, path)`。理由见 §7.3。

### 7.3 解析分支与错误码

```ts
// src/deployment.ts
async function resolveGithub(machine: Machine, config: unknown, probe: Probe, path?: string): Promise<GithubDeployment>
export async function resolveLocal(machine: Machine, config: unknown, probe: Probe, path?: string): Promise<LocalDeployment>
/** 保持原签名：GitHub 入口。函数体改为调用 resolveGithub。返回收窄类型，与基线调用方兼容。 */
export async function resolveDeployment(machine: Machine, config: unknown, probe: Probe, path?: string): Promise<GithubDeployment>
```

`resolveLocal` 用 `LocalGit.inspect()` 的结果填 `LocalHub.baseSha`：`inspect` 返回 `{ bare, baseSha }`，裸仓与 base 检查已在同一个调用里做过，不再多跑一次 git（§14.2）。

GitHub-only 的读取点按 §7.6 的表改成 `githubDeployment(this.deployment)` 取一次收窄值：`src/infra/commands.ts:66` 的 `repository` getter、`:76` 与 `:85` 的 `deployment.github.cli`、`src/sources/github.ts:102`、`:107`、`:221`、`:267`、`:303`、`:354`、`:364`、`:386`、`src/sources/github-pull.ts:24`、`:25`、`:42`、`src/sources/github-channel.ts:21`。`src/sources/kind.ts` 的 `ChannelLinks`（`:44`）只用 `Pick<Deployment, 'repository' | 'feishu'>`，字段可选后类型仍是可选的，**不需要改**；`src/sources/host.ts:32` 的 `SourceContext.deployment: Deployment` 也**不需要改**。这两个文件仍在 §13.3 的零改动承诺里。

为什么保留 `resolveDeployment` 的签名：`tests/deployment.spec.ts:7` 直接 import 它，`:61`、`:66`、`:70` 以 `(machine(), config, probe, path)` 调用。改签名会让这些调用参数错位，必须改现有测试；而「GitHub 模式现有测试不改而绿」是本设计证明默认行为不变的主要手段。保留签名后，调用方按 mode 选择入口（`src/app/setup.ts` 与 `checkAccounts`），测试一行不用动（P1-3）。

`resolveLocal` 依次检查，失败抛 `SetupError`，`place` 是 `'local'`：

| 检查 | 方法 | 错误码 |
| --- | --- | --- |
| `hub` 非空 | 字符串判断 | `localHubUnset` |
| `hub` 是绝对路径 | 字符串判断 | `localHubNotAbsolute` |
| `hub` 目录存在 | `statSync` | `localHubUnreadable` |
| 是裸仓 | `git --git-dir=<hub> rev-parse --is-bare-repository` 输出 `true` | `localHubNotBare` |
| `base` 分支存在 | `git --git-dir=<hub> rev-parse --verify refs/heads/<base>` | `localBaseMissing` |
| `operator` 可解析 | 配置为空时取 `os.userInfo().username` | `localOperatorUnset` |
| `authorName`/`authorEmail` 含 `\0`、`\r`、`\n` 或 `]` | 字符串检查，在写 `worker-gitconfig` 之前 | `localAuthorInvalid` |
| `authorEmail` 形似地址 | 含 `@` 且无空白 | `localAuthorInvalid` |

上表 8 行检查用到 7 个错误码，加 `localEnvironmentWrong`、`githubSourceInLocalMode` 共 9 个，要同步 `src/setup.ts:5` 的 `SETUP_PROBLEMS`、`SetupPlace` 增加 `'local'`，以及 `src/client/locales.ts` 的 `setup.<code>` 与 `problemSetupFix.local`（C27）。`tests/locales.spec.ts` 目前不覆盖 `SETUP_PROBLEMS`，所以另加一条测试（§11.1），不能只靠现有检查（C16、P2-1）。`localAuthorInvalid` 的英文文案把作者名与邮箱分开说，覆盖 name/email 两种情况；中文词条当前只提邮箱，客户端那笔补，本次改动不碰 client。

GitHub 模式的错误码与顺序一字不改：`resolveDeployment` 的 GitHub 路径就是把 v1 的函数体改名为 `resolveGithub`，`repositoryUnset`、`agentCli*`、`repository*` 的抛出条件与顺序照旧。

**GitHub Source 在本地模式的处理（P0-2）。** 机制是「profile 显式禁用 + 注册期守卫」：

- `cordis.patch.yml` 不改（bundle 面零改动，§10）。本地安装的 profile 配置里，`dsh-superagent-github` 那一行显式写 `disabled: true`。`examples/profile.cordis.patch.yml` 增加一份本地模式示例，把这一行与 `mode: local` 一起写出来。
- 守卫落在 `SourceRegistry.register()`：构造函数新增一个可选的第 4 个参数（默认放行），`register` 在 kind 生效前调用它；守卫拿到的 instance 就是 registry 自己 `resolve()` 出来的那份（`enabled = parsed.success && (stored?.enabled ?? true)`），与 `scope()` 读的是同一套启用规则。`Runtime` 注入的守卫在 `mode === 'local'` 且 GitHub kind 启用时拒绝注册，并记录 `SetupProblem('githubSourceInLocalMode')`；问题经 `Runtime.setupProblem` 与 `GET state.setup.problem` 出现在部署页。
- 落点不能放在 `Setup.resolve()`：它在 Runtime 构造的同步段里跑，早于兄弟插件注册 kind，恒不可达；修复前那条「启动断言」就是这么落空的（P0-1 修复笔）。
- 判定规则：没有 GitHub 设置块时按默认启用，要拒绝并记问题；`enabled:false` 与解析失败被降为未启用的坏 config 都正常注册、不报问题；注册期只判一次，切换模式要重启。
- 为什么不选「`github.ts` 的 `apply`/`watch` 按 mode 守卫」：那需要插件读到 `mode`，而 `SourceHost`（`src/sources/host.ts:23`）没有 mode；要么扩 `SourceHost` 接口（违反 §13.3 的零改动承诺），要么在插件里从 `deployment` 猜（setup 完成前 `deployment` getter 会抛）。profile 禁用把「装不装」交给安装配置，插件代码不用知道 mode。

无论选哪条，C18 的两处读取都要按 mode 收窄，作为第二道保护：`githubKind.environment.values` 与 `facts` 在 `deployment.mode !== 'github'` 时返回空对象（`src/sources/github.ts:100` 至 `:108`）。这样即使有人漏配 profile，也不会在主会话请求或面板渲染时 `TypeError`。

`checkAccounts` 按 mode 分派（P2-8）：`src/app/setup.ts:61` 至 `:63` 现在是「非 feishu 一律 `resolveDeployment`」，改为 `block === 'source:local'` 时 `resolveLocal`、`block === 'source:github'` 时 `resolveDeployment`、`source:feishu` 不变。这样在面板保存本地 hub 配置时，校验用本地解析器，错误 place 与 block 的 `local` 相同，不会被 catch 吞掉。

`Settings` 的 `SourceInstanceSchema`（`src/policy.ts:98`）本来就允许任意小写 id 与任意 config 对象，不需要迁移。

### 7.4 worker git 配置

`writeEnvironment`（`src/infra/environment.ts:79`）改成接受具体类型的 deployment，并按 mode 写不同内容：

| 项 | GitHub 模式 | 本地模式 |
| --- | --- | --- |
| `[user] useConfigOnly = true` | 写（`:109`） | 写，同时下一行写 `[user] name` 与 `email`（见下） |
| `[credential] helper =`（清空继承来的 helper） | 写（`:110`） | 写，保留 |
| `[credential "https://github.com"] helper` | 写 `!<gh> auth git-credential`（`:111`） | 不写 |
| `[url "https://github.com/"] insteadOf` | 写 `git@github.com:` 与 `ssh://git@github.com:`（`:112`） | 不写 |
| `[filter "lfs"]` 四行 | 写（`:114`） | 写（同一个仓库可能用 LFS） |
| `gh` shim | 转发到配置的 gh（`:100`） | 用现成的 `fail()` 写失败脚本（`:99`），说明「本安装是本地模式，没有 GitHub 账号」，退出码 1 |
| `lark-cli` shim | 写（`:101`） | 写（Feishu 与模式无关） |
| 被屏蔽命令的 shim 提示语 | 提到 `gh` 与登录名（`:103`） | 换成本地模式的说法，不提登录名 |

本地模式的 `[user]` 段从 `LocalHub.authorName`/`authorEmail` 取值：

```ini
[user]
	useConfigOnly = true
	name = <authorName>
	email = <authorEmail>
```

这样 `git commit` 不需要任何提示词技巧就能拿到确定的身份：`useConfigOnly` 禁止 git 猜，`[user]` 给出唯一来源，`GIT_AUTHOR_*` 被清空也不影响（`GIT_AUTHOR_*` 只是覆盖，不是来源）。这就是 P0-4 选定的方案：配置 → `worker-gitconfig` 是提交身份的实际来源，配置 → 两个环境变量是报告与提示词的可见来源；两处同源。

`[credential] helper =` 这行必须保留。它把操作者全局 gitconfig 里继承来的 helper 清空，本地模式没有自己的 helper，更不能让 worker 用上操作者的。删掉等于把操作者的 Git 凭据交给 worker。

`agentVariables`（`src/infra/environment.ts:45`）不按模式分：本地模式一样要清掉 `GH_TOKEN`、`GITHUB_TOKEN` 与 `GIT_*` 位置变量、固定 `GIT_CONFIG_GLOBAL`。清掉 token 在本地模式只会更安全。

### 7.5 启动校验分支

`verifyEnvironment`（`src/infra/environment.ts:138`）按 mode 分：

- GitHub：现有断言，一字不改。
- 本地：断言四件事。一，`git config -z --show-origin --get-all credential.https://github.com.helper` 输出为空。二，`git config --get user.useConfigOnly` 为 `true`。三，`git config --get user.name` 与 `git config --get user.email` 分别等于配置里的 `authorName`/`authorEmail`。四，`git config --get-regexp '^filter\.lfs\.'` 非空。任一不满足抛 `localEnvironmentWrong`，place 为 `'local'`。

代价：本地模式的校验不验证「GitHub 凭据能用」，因为本地模式不需要它；它验证的是相反的事——环境里没有能用的 GitHub 凭据，且有确定的提交身份。

`verifyDirectory`（`src/infra/environment.ts:149`，检查工单目录里没有 `credential.*` 与 `http.*extraheader`）两种模式都保留。本地克隆同样可能被操作者的全局 git 配置污染。

另有一条与 mode 无关的启动能力断言：`DshExecutor` 构造时检查 subagents 服务是否提供 `waitForTreeWork`、`listDescendants`、`interrupt`。缺一个就抛 `UnsupportedDshError`，把缺失的方法名写进 `worker` 健康项；`stopWork` 在工单结束后不吞这个错误。它校验的是 DSH 版本能力而不是配置，所以不放进 `verifyEnvironment`。支撑版本见 §10。

### 7.6 消费点清单

`deployment.repository` 与 `deployment.github` 的全部消费点，以及本地模式下的处理。这张表是 P0-2、P0-3、P1-6 的落点，实现时按表逐行改：

| 位置 | 用途 | 本地模式处理 |
| --- | --- | --- |
| `src/app/http.ts` 的 `setupView` 里的 accounts | 面板部署页展示 | 本地模式返回 `{ mode: 'local', local: { hub, upstream, base, operator, authorName, authorEmail } }`；GitHub 模式的 `accounts` 与基线完全一致，不带 `mode` 字段。`mode` 只在本地模式出现，客户端按 `mode`/`local` 是否存在收窄（代价见 §7.7） |
| `src/app/http.ts` 的 `setupView` 的 `problem`、`deploymentProblem` 与 `sourceProblem` | 面板部署页与 overview 的 Setup 问题 | `setupView` 带三个字段：`problem` 是合并行（旧消费方继续读它），`deploymentProblem` 只装 setup 自身的失败，`sourceProblem` 只装注册期拒绝。三个字段挂在 `HttpHost` 上（由 runtime 的 httpHost 接线），`Runtime` 不暴露同名 getter，状态视图与 overview 都读 `HttpHost` 的 getter。部署页以 `deploymentProblem` 为主问题显示部署检查失败，注册期提示只在两类并存时出现；overview 仍分成 `setup` 与 `source-registration` 两种问题类型，后者用 `problemSourceRegistration` 与 `problemSourceRegistrationFix` 词条、不给「重新检查」按钮；`views/sources.ts` 的 Source 卡片优先显示注册期问题 |
| `src/app/views/settings.ts:36` `kind.facts(setup.deployment)` | Source 卡片事实 | GitHub kind 的 facts 按 mode 返回空对象（C18） |
| `src/app/runtime.ts:151` `pullEndNotices` | 工单因 PR 结束时的对外消息 | 只在 GitHub 模式调用 |
| `src/app/runtime.ts:185` `links()` | 给 Channel 拼链接 | 本地模式只带 feishu 部分 |
| `src/app/runtime.ts:162` 至 `:163` `toolHost.github` | worker 工具集的 GitHub 上下文 | 本地模式不提供（`ExecutorToolsHost.github` 改可选） |
| `src/app/tools/executor.ts:19`、`:82`、`:88` | `pr_number` 描述与 `readPull` | 无 github 上下文时描述改成中性句、`pr_number` 被忽略（P0-3） |
| `src/app/tools/main.ts:209` 至 `:212` `orchestrator_eval_read` | Eval 的仓库读取 | 本地模式从 schema 去掉 `file`/`directory`（P1-6） |
| `src/app/assessment.ts:266` `readRepositoryPath` | Eval 读仓库 | 本地模式不进入该分支 |
| `src/app/resources.ts:54`、`:209` `github/…` 资源 | worker 与主会话读 GitHub 原文 | 本地模式不注册该资源 |
| `src/infra/commands.ts:66` `repository` getter | GitHub API 路径限制 | 改成 `githubDeployment(this.deployment).repository`；本地模式没有调用方，但 getter 本身要能编译（R2 P0-1） |
| `src/infra/commands.ts:76`、`:85` | 直接读 `this.deployment.github.cli`（gh 与 lark 的 CLI 调用） | 改成 `githubDeployment(this.deployment).github.cli`；不收窄在 strict 下就编译不过（R3 N1） |
| `src/infra/commands.ts:97` | 经上面两个 getter 与方法的内部调用 | 不单独改 |
| `src/sources/github.ts:100` 至 `:108` `environment`/`facts` | 工单环境与面板事实 | 按 mode 收窄（C18） |
| `src/sources/github.ts:221`、`:267`、`:303`、`:354`、`:364`、`:386` | 轮询、CI、事件处理里读仓库与账号 | 每个入口取一次 `githubDeployment(ctx.deployment)`；本地安装不装这个插件，运行期到不了，但代码要编译（R2 P0-1） |
| `src/sources/github-pull.ts:24`、`:25`、`:42` | PR 归属与结束判断读仓库与登录名 | 入参从 `Pick<Deployment, …>` 改成 `GithubDeployment`，调用方已在 github.ts 收窄 |
| `src/sources/github-channel.ts:21` | 发评论前读 repository 与登录名 | 一次 `githubDeployment(commands.deployment)` 收窄；可选字段下这三行编译不过 |
| `src/app/setup.ts:61` 至 `:63` `checkAccounts` | 保存 Source 配置前校验 | 按 mode 分派（P2-8） |

`src/sources/github*.ts` 的其余代码不动。本地安装不装这个插件（§7.3 的 profile 禁用），它的读路径不会执行；这里的收窄只为编译通过与错误边界清晰。

**bundle 面到底改不改（写死）**：`cordis.patch.yml` 不改，`package.json` 的 `exports` 不改，`tsdown.config.ts` 的 entry 不改。改的是本地安装的 profile 配置（仓库外或 `examples/` 的示例）、`github.ts` 的十处读取、`github-pull.ts` 的三个签名与 `commands.ts` 的三处读取（getter 与两处 `github.cli`）。这条写进 §10 的兼容表，也写进 §13.3 的零改动承诺。

### 7.7 面板

Source 卡片不用改：`SourceCard`（`src/client/source.tsx:14`）按 `SourceKind.fields` 渲染，本地 kind 的 7 个可编辑字段与 4 个 `fact` 字段（键名见 §5.2）都自动出现，`facts` 自动显示。

部署页要改：`src/client/deployment.tsx:65` 那块 KeyValues 按 mode 显示不同行（本地显示 hub、upstream、base、operator 四行，替代 GitHub 的 repository/agent/feishu；作者信息留在 Source 卡上）。部署页以 `deploymentProblem` 为主问题显示部署检查失败；注册期拒绝只在 `deploymentProblem` 与 `sourceProblem` 同时存在时以提示出现，单独出现时不占部署页的主问题位（由 Source 卡与 overview 显示）。

词条要加五组：`setup.local*`、`problemSetupFix.local`、`problemSourceRegistrationFix`、`deploymentLocal*`、`deploymentSourceProblem`。其中 `problemSourceRegistrationFix` 是注册期拒绝专用的修复文案（在 profile 里禁用 `dsh-superagent-github` 然后重启），**不借用** `problemSetupFix.local`；`src/client/source.tsx` 在 `problem.code === 'githubSourceInLocalMode'` 时显示这条提示而不是「重新检查」按钮，overview 的 `source-registration` 行同样不给按钮。漏 key 会显示原始 key（C27、P2-1）。

`GET state` 的形状：`mode: 'local'` 只在本地模式出现；本地 `accounts` 为 `{ mode: 'local', local: { hub, upstream, base, operator, authorName, authorEmail } }`；GitHub 模式下 `accounts` 保持基线的 `{ repository, agent, feishu }`，**不带 `mode` 字段**，GitHub 形状零变化。另有可选的 `deploymentProblem`（setup 自身失败）与 `sourceProblem`（注册期拒绝）；`problem` 是两者的合并行，旧消费方继续读它。代价：消费者不能用统一的 `accounts.mode` 判断模式，客户端要在 `api.ts` 里加 account 联合与守卫（`localAccountsOf` / `githubAccountsOf` 这类），按 `mode` 或 `local` 是否存在收窄；换来 GitHub 面板的既有断言一行不改。

`GET state` 的返回类型在 `src/app/http.ts` 的 `StateView`（`ReturnType<typeof stateView>`），`src/client/api.ts` 只是类型别名，跟着改。客户端 `text.ts` 的 `setupProblemOf` 先取注册期问题、再退回部署问题，与 §7.6 的问题顺序一致。

`POST setup/check` 的响应类型是 `{ restarting: boolean; problem?: SetupProblem }`（`src/app/api.ts`）。注册期问题下返回 `200 { restarting: false, problem }`：告诉调用方这次没有重启、问题在注册期，不返回 400 `setupComplete`，也不假装需要重启；其他情况保持原来的 `{ restarting: true }`。面板据此在注册期问题下不显示「重新检查」按钮。

词条的落点是 `src/client/locales.ts` 的 `TEXT` 表：它是单一表、每个键的值是 `[zh, en]` 二元组，类型由 `as const satisfies Record<string, readonly [string, string]>` 约束（C29）。所以「中英必须成对」在类型层就成立，实现时只加一行；现有测试 `tests/locales.spec.ts:9` 至 `:13` 只能抓「缺 en」这一侧，不要把它当成双语一致性的保证。

### 7.8 启动顺序与引导

第一次进本地模式，人和插件的动作顺序：

1. 人改 profile 的 `cordis.patch.yml`：`mode: local`，并把 `dsh-superagent-github` 那一行设为 `disabled: true`，重启。
2. 插件起来，本地 kind 注册，`settings.sources.local` 为空。`SourceRegistry.resolve` 用 `LocalConfigSchema.parse({})` 成功（`hub` 默认空串），面板可读（这是 P0-1 修的点）。`resolveLocal` 发现 `hub` 为空，抛 `SetupError('localHubUnset')`，`configured()` 为 false，界面进入 `paused/setupPending`（C4 的现有行为）。
3. 人在面板的 Source 页看到「本地」卡片，填 `hub`、`upstream`、`base`、`operator`、作者两项。保存会先走 `checkAccounts` 的本地分支校验，再触发重启（`SETUP_FIELDS`）。填错时错误 place 是 `local`，直接显示在这张卡片上。
4. 重启后 `resolveLocal` 通过，`configured()` 为 true，`sessions.install`、`executor.install`、`passes.start`、`effects.start` 执行，主会话就绪。
5. 人在面板的 Policy 页把本机用户名加进「本地」来源的允许名单。
6. 操作者在主会话里说需求，模型调 `orchestrator_request`。

第 3 步之前插件拉不起主会话，这是现有 Setup 检查的自然结果，不是新增限制。第 2 步与 v1 的差别是：v1 会让第 2 步抛 ZodError、面板 500；现在它是一条正常的 Setup 问题。

## 8. 执行与交付

### 8.1 本地 hub 仓库布局

```
<workspace>/                    # 操作者选的目录，不在插件管理的路径里
  project.git/                  # 裸仓，hub
  upstream/                     # 可选：上游仓库的本地克隆，只给人用

<stateDir>/work/                # 工单目录，来自 executor.directory，默认在 stateDir 下
```

hub 的初始化由人做，插件不写操作者的目录树：

```sh
git init --bare <workspace>/project.git
git -C <workspace>/upstream push <workspace>/project.git HEAD:refs/heads/main
# 或者从上游直接取：git -C <workspace>/project.git fetch <upstream-url> '+refs/heads/*:refs/heads/*'
```

三个决定：

- **hub 是裸仓，不是带工作区的仓库。** 带工作区的仓库同一时间只能检出一个分支，多工单并行会互相踩。裸仓让每个工单在自己的克隆里检出自己的分支。
- **hub 不配置上游 remote。** 配置了就有被 push 的可能；上游地址只放在插件配置的 `upstream` 字段里（D3：填，但插件不写）。代价是人手动 push 时要用完整 URL 或自己加临时 remote。
- **插件不初始化 hub。** 首启创建目录、跑 `git init --bare` 属于在操作者磁盘上写东西，超出「读配置、校验配置」的范围；hub 里该有哪些分支属于人的决定。代价是首次配置多一条命令。

### 8.2 prepare 命令模板

`executor.prepare`（`src/policy.ts:91` 的 `ExecutorConfigSchema.prepare`）继续是 `sh -c` 执行的一段脚本，cwd 是工单目录的父目录（`src/executor/dsh.ts:254`），环境变量里有 `DSH_SUPERAGENT_NAME` 与 §5.8 的 6 个本地变量。

模板 A，每个工单完整克隆（默认）：

```sh
git clone --branch "$DSH_SUPERAGENT_LOCAL_BASE" "$DSH_SUPERAGENT_LOCAL_HUB" "$DSH_SUPERAGENT_NAME" &&
git -C "$DSH_SUPERAGENT_NAME" switch -c "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME"
```

代价与边界：克隆体积等于仓库体积乘以工单数。小仓没问题；大仓（带二进制资产或长历史）会慢，而且 prepare 有 10 分钟超时（C10）。

模板 B，共享对象库加 worktree（大仓可选，人自己写进配置）：

```sh
cache=/absolute/path/to/cache.git
[ -d "$cache" ] || git clone --bare "$DSH_SUPERAGENT_LOCAL_HUB" "$cache"
git -C "$cache" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git -C "$cache" fetch origin
git --git-dir="$cache" worktree add -b "${DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX}$DSH_SUPERAGENT_NAME" \
  "$PWD/$DSH_SUPERAGENT_NAME" "origin/$DSH_SUPERAGENT_LOCAL_BASE"
```

这里换过两次写法，第三次才跑通，过程写清以免再退回错版本：

- v1 用 `git clone --bare` 后直接 `fetch origin`：裸克隆不产生 `remote.origin.fetch`，fetch 只把 HEAD 写到 `FETCH_HEAD`，`worktree add ... origin/$BASE` 报 `invalid reference`（R1 P1-7）。
- v2 改用 `git clone --mirror`：mirror 会把 `remote.origin.mirror` 设成 `true`，worker 的普通推送 `git push origin HEAD:refs/heads/<branch>` 直接报 `fatal: --mirror can't be combined with refspecs`；同时 mirror 的 fetch refspec 是 `+refs/*:refs/*`，会往 `refs/heads/*` 写，工单已经检出的分支被占用时 fetch 报 `refusing to fetch into branch`（R2 P1-7，本机 `/tmp` 复现）。
- v3 用裸克隆加一条显式 fetch refspec：fetch 只更新 `refs/remotes/origin/*`，不碰 `refs/heads/*`，push 走普通 refspec，没有 mirror 标志。worktree 的起点用 `origin/$BASE`。

v3 的命令在一个临时仓里跑通过：裸仓建缓存、`worktree add` 出工单目录、工单里 commit 后 `git push origin HEAD:refs/heads/ticket/<name>` 成功、随后 `git fetch origin` 与 `git rebase origin/main` 都成功。这类验证属于 §11.5 的手工验收：模板 B 不进自动测试，但必须每次改文档时在临时仓复跑一遍。

代价写清：worktree 共享对象库，一个 worker 在库里跑 `git gc --prune=now` 会影响其它工单；工单目录删掉后要在缓存库里 `git worktree prune`，否则留下失效记录。缓存库自己的 `refs/heads/*` 会随裸克隆存在，但本模板只用 `refs/remotes/origin/*` 作为起点，不依赖它。

默认不给这个模板，只在文档给愿意承担的人。

两种模板的共同点：起点都来自 hub 的 `base` 分支，而不是上游远端。上游前进后，人要把新 base 同步进 hub（§16），否则新工单起点落后。

### 8.3 分支命名与提交身份

- 分支：`<branchPrefix><$DSH_SUPERAGENT_NAME>`，默认 `ticket/<name>`。`<name>` 是 `ticketExecution` 生成的短名，含工单 id 前 12 位去重（`src/executor/dsh.ts:57` `ticketWorktreeName`）。
- 推送目标：`origin`，即 hub 的路径。凭据不需要，`GIT_ASKPASS` 与 `GIT_TERMINAL_PROMPT=0` 已经在 `agentVariables` 里设好（`src/infra/environment.ts:54`），凭证提示会直接失败而不是卡住。
- 提交身份：来自 `worker-gitconfig` 的 `[user] name/email`，值取自 `LocalConfig.authorName`/`authorEmail`（§7.4）。`useConfigOnly=true` 禁止 git 用全局或系统身份，所以只有这一个来源，确定且可核对。
- worker 报告里写 `author=$(git config --get user.email)`、分支名与 commit sha；人 review 时用 `git log --format='%an <%ae>'` 核对，判据是等于 `authorName <authorEmail>`。

这一段是 P0-4 的处理结果。v1 只写了「按提示词里写的作者提交」，却没有定义作者是什么；现在作者是配置项，实际来源是 `worker-gitconfig`，可见来源是两个环境变量，三处同源。

### 8.4 worker 的报告与工单终止态

worker 的报告走现有通道：`orchestrator_report` 写入工单，`reportRelay`（`src/app/notices.ts:121`）把 ready、blocked、failed、dropped 与问题 relay 到主会话。本地模式要求报告里额外写：分支名、commit sha、跑过的验证命令、作者邮箱。

**本地工单的终止态是 `completed`，不是「待评审」（P2-9）。** 代码事实：`ready` 报告在 `ticket.follows` 为空时直接把工单结束为 `completed`（`src/core/assignments.ts:128` 至 `:132`，`end` 在 `src/core/tickets.ts:345`）；`person/review` 阶段只在工单未结束时出现（`src/core/stage.ts:15`）。本地模式没有 PR、不调 `bindThread`，`follows` 永远为空，所以：

- 工单在 worker 报 ready 的同一事务里结束，状态 `completed`，面板不再显示「待评审」。
- 主会话收到一条 `worker_report` relay，里面是 ready 报告与分支、sha。
- 分支留在 hub，review 在插件之外由人做（§8.5）。插件里没有 review 门禁、没有 approve 动作、没有 PR 状态。

代价：工单状态不表达「人还没 review」。想知道分支有没有被推上游，只能看 hub 与人自己的记录。这是本地模式的取舍：review 是人的动作，不建模进工单。

### 8.5 人 review 后手动推上游

插件的代码里没有任何一处会 push 到 `upstream`（D3），这是配置与代码约束，不是提示词约束。人 review 的步骤：

```sh
HUB=<workspace>/project.git
BRANCH=ticket/<name>
BASE=main

# 1) 看改了什么
git -C "$HUB" log --oneline "$BASE..$BRANCH"
git -C "$HUB" diff --stat "$BASE...$BRANCH"
git -C "$HUB" diff "$BASE...$BRANCH"

# 2) 在干净克隆里跑验证（worker 的目录可能被改过）
git clone "$HUB" /tmp/review && git -C /tmp/review switch "$BRANCH" && (在 /tmp/review 里跑项目的测试)

# 3) 用自己的账号推上游
git -C "$HUB" push <upstream-url> "refs/heads/$BRANCH:refs/heads/$BRANCH"
```

推送前必须过的检查项，每条都有可执行的验证：

| 检查 | 命令 | 不过怎么办 |
| --- | --- | --- |
| 基线正确 | `git -C "$HUB" merge-base --is-ancestor "$BASE" "$BRANCH"` | 让 worker 在工单里 rebase 到 hub 的 base |
| 分支里只有这个工单的提交 | `git -C "$HUB" log --format='%h %s' "$BASE..$BRANCH"` | 发现夹带就停，让 worker 重整 |
| 作者是配置的身份 | `git -C "$HUB" log --format='%an <%ae>' "$BASE..$BRANCH"` | 与环境变量里的作者比对，不一致就查 `worker-gitconfig` |
| 没有凭证与大文件 | 对 `git -C "$HUB" diff "$BASE...$BRANCH"` 的输出跑 `grep -nE` 找 `PRIVATE KEY`、`ghp_`、`xoxb-`；再用 `--stat` 看体积最大的几个文件 | 停，删掉再推 |
| 测试真的跑过 | 第 2 步的干净克隆里跑一遍 | 跑不过就不推 |
| hub 没有上游 remote | `git -C "$HUB" remote -v` 输出为空 | 有人加过就删掉 |

最后一条同时是自动化边界的证据：hub 里没有可推的远端，插件即使被提示词带偏也推不出去。代价是人推上游要敲完整 URL。

如果上游本身是 GitHub，人用自己的账号开 PR，dsh-superagent 完全不参与。PR 描述、CI、review 都不在 agent 的视野里。

### 8.6 工单结束后 hub 的清理

插件不清理。工单结束后分支留在 hub，工单目录留在 `<stateDir>/work`。清理是人的动作：

```sh
HUB=<workspace>/project.git
git -C "$HUB" branch -D "ticket/<name>"      # 上游已合并后
rm -rf <stateDir>/work/<name>
```

理由：本地模式下分支是唯一的交付物，自动删会把交付记录删掉。代价是长期使用后 hub 里会有大量已合并分支，需要人定期清理。若将来要自动化，做成面板上一个「清理已合并分支」按钮，由人点，不由 agent 决定。

## 9. 提示词改动

### 9.1 本地提示词的全量清单

v1 只换了角色段、工作段与交付段，评审指出 `dispatch`、`communication`、`subscriptions`、`replies` 里仍有 PR/GitHub 指令（P1-5）。本版按「每个含 GitHub/PR 的内置段都有一份本地文本」处理，逐段对照如下。计数来自 `grep -ciE "github|pull request|\bPR\b|\bgh \b|merge"`：

| 内置段（part key） | 现有文件 | GitHub/PR 提及 | 本地文件 | 为什么需要 |
| --- | --- | --- | --- | --- |
| `runtime/shared` | `prompts/shared.md` | 0 | 复用 | 与 Source 无关 |
| `runtime/orchestrator` | `prompts/orchestrator.md` | 2 | `prompts/orchestrator-local.md` | 「Act only as the deployment's GitHub account」等 |
| `runtime/worker` | `prompts/worker.md` | 3 | `prompts/worker-local.md` | 「Use gh for ALL GitHub operations」与作者来源 |
| team `communication` | `prompts/team/communication.md` | 24 | `prompts/team/communication-local.md` | 交付话术以 PR 链接为主 |
| team `scope` | `prompts/team/scope.md` | 3 | `prompts/team/scope-local.md` | 「carries the PR through review and CI」 |
| team `delivery` | `prompts/team/delivery.md` | 16 | `prompts/team/delivery-local.md` | PR 证据、自动合并、合并 CLI |
| `runtime/subscriptions` | `prompts/subscriptions.md` | 3 | `prompts/subscriptions-local.md` | PR 绑定与关闭结束工单 |
| `runtime/replies` | `prompts/replies.md` | 4 | `prompts/replies-local.md` | GitHub 评论与 IM 的分流规则 |
| `runtime/dispatch`（主会话） | `prompts/dispatch.md` | 10 | `prompts/dispatch-local.md` | 候选卡片以 Issue/PR 为对象、CI 反馈 |
| `runtime/work`（worker） | `prompts/work.md` | 18 | `prompts/work-local.md` | PR 流程、`gh` 命令、评审线程 |
| `runtime/admission`（主会话） | `prompts/admission.md` | 0（但要求读仓库） | `prompts/admission-local.md` | 本地模式不读仓库（C22） |
| `runtime/handoff`（两角色） | `prompts/handoff.md` + `handoff-orchestrator.md` + `handoff-worker.md` | 1 + 0 + 1 | `prompts/handoff-local-orchestrator.md` 与 `prompts/handoff-local-worker.md`（按角色分文件） | 交接问题写在 GitHub 线程里；本地两角色的提示词互不出现对方的工具名（worker 不提 `orchestrator_reply`，orchestrator 不提 `orchestrator_report`），但两份都保留两条共享规则：model retry 诊断写在工单卡片的 `model_retry`，空 final 仍保留成功报告 |
| `runtime/environment` | 生成段 | 0 | 复用 | 来自执行环境变量 |
| `runtime/policy` | 生成段 | 0 | 复用 | 来自 Policy |
| `skill/github` | `skills/dsh-superagent-github/SKILL.md` + `prompts/cli.md` | 全部 | 本地模式不注册 | `gh` 在本地不可用 |
| `skill/feishu`（配了 Feishu 时注册） | `skills/dsh-superagent-feishu/SKILL.md` + `prompts/cli.md` | 1（`cli.md` 的 gh 用法） | 复用技能正文并去掉 PR/merged 提法，`cli.md` 拆成通用段与 `cli-github.md` | 本地模式仍注册 Feishu 技能，旧 `cli.md` 会教 gh、技能正文会带 PR 词（R2 P2-3） |
| `skill/local` | 新增 | — | `skills/dsh-superagent-local/SKILL.md` | hub 操作、分支规则、不推上游 |

14 个新提示词文件（12 个段落文件、1 个技能目录、1 个 `cli-github.md`），另改 `cli.md` 与 Feishu 技能正文两份。为什么整份替换而不是在末尾补一段覆盖说明：模型对互相矛盾的指令选择不稳定，前面写「用 gh 做所有 GitHub 操作」、后面写「没有 GitHub」，行为不可预测。代价是两份文案要同步维护；判据是每一段都有对应的 GitHub 版与本地版，改动其中一版时跑 §11.1 的 compose 快照，快照会逼着人看另一版。

### 9.2 接入方式（D4）

不改 `context.ts` 的公共常量。新增 `src/app/context-local.ts` 提供本地文本；选择动作留在 `prompts.ts`，并且**同一个 part key 按 mode 换文本**，不新增 9 个 `*-local` 键。

为什么不用「新增键」：`promptParts()`（`src/app/prompts.ts:102` 至 `:116`）用固定的 `runtime/${role}`、`runtime/subscriptions` 等键取文本，`builtIn()`（`:77`）也没有 mode 入参。新键即使写进 `PART_KEYS`，compose 也读不到，只会变成面板可覆盖但 override 永不生效的死面（R2 P1-1）。改法是让 mode 沿调用链传下去：

```ts
// src/app/prompts.ts（签名）
export function builtInParts(mode: DeploymentMode): Readonly<Record<PartKey, BuiltInPart>>
export function builtInPart(part: string, mode: DeploymentMode): BuiltInPart | undefined
export function builtIn(config: PromptConfig, part: string, mode: DeploymentMode): string
export function promptParts(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string }, mode?: DeploymentMode)
export function composePrompt(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string }, mode?: DeploymentMode): string
```

`mode` 省略时默认 `'github'`，这样所有 GitHub 调用点（含 `tests/prompts.spec.ts` 直接调模块函数的地方）不用改。`PART_KEYS` 只追加 `skill/local` 一个键；12 个本地段落文件按原键映射（`runtime/orchestrator`、`runtime/worker`、`runtime/subscriptions`、`runtime/replies`、`runtime/dispatch`、`runtime/work`、`runtime/admission`、`runtime/handoff/orchestrator` 与 `runtime/handoff/worker` 各用自己角色那份 handoff、`skill/feishu`、`skill/github`，后两者本地模式不注册 github、feishu 正文复用）。

`Prompts` 类（`src/app/prompts.ts:135`）的改动：

1. 构造函数加 `mode: () => DeploymentMode`，带默认 `() => 'github'`（照现有 `feishu: () => boolean` 的写法）。写成必填会打红 `tests/prompts.spec.ts` 与 `tests/migration.spec.ts` 的现有 4 参构造（R3 N10）。
2. `defaults(): PromptConfig`：按 mode 返回团队三段默认值，本地模式用 `team/*-local.md`。
3. `parts()`：按 mode 返回内置段文本表，内部调 `builtInParts(this.mode())`。
4. `current()`（`:149` 至 `:151`）：冷启动 revision 0 改为返回与基线同形的 `{ revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: this.defaults() }`，不再调模块级 `defaultPrompts()`（基线没有 `currentMetadata` 这个成员，R3 N8）。这是 R2 P1-1 的核心：不改这里，本地模式首启的团队三段仍是 GitHub 文本，`sessions.ts:247` 直接拿 `version.config` 拼系统提示词。
5. `compose()`（`:142`）：把 `this.mode()` 传给 `composePrompt`；`preview()` 同样传 mode。
6. `validate()`/`savePrompts` 不改：人保存的是什么就存什么。

`builtInParts` 在基线是单槽缓存（`src/app/prompts.ts:50` 的 `let parts`、`:55` 的 `parts ??=`）。改成带 mode 参数后，缓存必须按 mode 分键（两个槽或 `Map`），否则同一进程里先跑本地再跑 GitHub 会读到对方的文本，§11.1 同时要本地 compose 与 GitHub 快照的用例会互相污染（R3 N9）。

模块级的 `defaultPrompts()`（`:42`）保留原样，继续返回 GitHub 默认值：`src/app/migration.ts`（旧配置迁移）与 `tests/prompts.spec.ts` 依赖它，`tests/prompts.spec.ts:51` 的段名列表与 `:53` 的内置常量子串断言都按 GitHub 模式跑，不受影响。面板与资源读取改为走宿主方法：

- `src/app/http.ts:127` 至 `:128`：`builtInParts()` 改读 `runtime.prompts.parts()`，`defaultPrompts()` 改读 `runtime.prompts.defaults()`。
- `src/app/resources.ts:62` 的 Pick 加 `'defaults'`、`'parts'`；`:180` 至 `:181` 改读宿主方法。

`context.ts` 只改一行：`sourceSkills` 对象加 `local` 键，类型从 `Record<'feishu' | 'github', string>` 放宽为 `Record<'feishu' | 'github' | 'local', string>`（`src/app/context.ts:14`）。面板的提示词页用 `Object.keys(sourceSkills)` 列出内置技能（`src/app/http.ts:129`），加键后自动出现。

两条与技能注册相关的改动（R2 P2-6）：`src/app/skill-files.ts:24` 的 `bundledSkills` 加 `local: load('local')`，让 `sourceSkills.local` 有正文；`src/app/sessions.ts:320` 的 bundled 判定从 `name === 'feishu' || name === 'github'` 改成包含 `'local'`，否则本地技能拿不到 `resourceBase`、描述退化成正文前 120 字（C30）。

`src/app/migration.ts` 不动：它只处理 GitHub 时代的旧配置，继续用 `context.ts` 的 GitHub 默认值是对的（`migration.ts:12`、`:290`、`:304`、`:320`）。`tests/prompts.spec.ts` 不动：模块级函数默认 mode 为 `'github'`，段名与文本与基线一致（`tests/prompts.spec.ts:51`、`:53`）。

### 9.3 团队三段与默认文本

`TEAM_SECTIONS`（`src/app/prompts.ts:14`）仍是 communication、scope、delivery 三段。默认文本由 `Prompts.defaults()` 按 mode 选：冷启动的 `current()`（`:149` 至 `:151`）与面板展示都走它，本地模式用 `team/*-local.md`；模块级 `defaultPrompts()` 保持 GitHub 文本给迁移与旧测试用。

面板的提示词页用 `promptPart.<part>` 词条显示每个 part 的名字；新增 `skill/local` 这个 part 时要在 `src/client/locales.ts` 加 `promptPart.skill/local`（中英「本地技能 / Local skill」），否则面板显示原始 key。

`local` 是内置 Source 技能的保留名：`Prompts.reservedSkillNames` 检测团队技能与内置名的冲突，**两种模式都在提示词页显示警告**，文案按模式不同。GitHub 模式下团队 `skills.local` 完整保留：正文取团队、description 由团队正文派生（取前 120 字）、没有 resourceBase，与基线一致；但保存这个保留名会被拒绝，警告文案是 `promptReservedSkillsGithub`（团队文本优先，但保存会拒绝，请改名）。本地模式内置技能优先，同名的团队技能被忽略，警告文案是 `promptReservedSkillsLocal`（内置技能优先，团队同名片被忽略，请改名）。保留名的注册查 `Prompts.builtinSkill(name)`，按模式生效（`local` 只在本地模式、`github` 只在 GitHub 模式、`feishu` 配了就生效），`GET prompts` 带 `localMode` 让面板选文案。升级处理（提示改名、GitHub 保存拒绝）与发布说明留给 P4 的部署与提示词文档成文。

一个必须写明的副作用：`PromptConfig` 里存的是**文本**，不是「用哪个默认」。先在 GitHub 模式保存过提示词版本（`Prompts.save` 把当时的默认值存进 revision），再切到本地模式，会继续用 GitHub 那版文本。处理办法写进部署文档：切模式后去面板的提示词页检查三段，必要时点「恢复默认」。代码上不做自动改写，因为那会覆盖人写过的内容。

### 9.4 本地技能

`skills/dsh-superagent-local/SKILL.md` 讲 hub 的位置、分支规则、push 到 origin、绝不推上游、`gh` 为何不可用、提交身份从哪来。它与 `skill/local` 这个 part 一一对应，本地模式的 `skills()` 注册它，不注册 `github`。

`prompts/cli.md` 要拆。它现在同时被拼进 `skill/github` 与 `skill/feishu`（`src/app/prompts.ts:55` 与 `:68`），而 `skill/feishu` 在配了 Feishu 时才注册；本地模式不注册 github 技能但可能注册 feishu 技能，于是 `prompts/cli.md:6` 的「Use gh for every GitHub call」会进本地模式的技能面（R2 P2-3）。改法：`cli.md` 只留通用读法（lark-cli、分页、退出码这些），gh 用法移到新增的 `prompts/cli-github.md`；`skill/github` 拼 `cli.md` 加 `cli-github.md`，`skill/feishu` 只拼 `cli.md`。本地模式下 gh 那条不会出现，且 `skill/feishu` 仍完整。

本地技能的另一半在注册侧（R2 P2-6）：`sourceSkills.local` 的正文来自 `skill-files.ts` 的 `load('local')`，技能描述与 `resourceBase` 由 `sessions.ts:320` 的 bundled 判定给，两处都已列进 §18 的提交 5。单测断言本地技能的描述与 `resourceBase` 与 GitHub 技能同形。

### 9.5 提示词验收

本地 compose 必须一个 GitHub/PR 词都不含。判据用正则，打在 compose 后的整段文本上：

```sh
# 期望输出为空
grep -nEi 'github|pull request|\bPRs?\b|\bgh \b|merge' <(node compose-local-prompt.mjs)
```

这条测试是 §11.1 的一项（`tests/local-prompts.spec.ts`）。它比「人工读一遍」可靠：新增一段忘了本地化，这条会红。比 v2 多两件事：一是按真实运行路径取文本，冷启动走 `current()` 而不是测试自己塞默认值（R2 P1-1）；二是把注册后的技能正文也扫一遍，尤其是配了 Feishu 时注册的 `skill/feishu`，否则 `cli.md` 里那句 gh 用法扫不到（R2 P2-3）。GitHub 模式的 compose 另做快照，逐字与基线一致。

## 10. 兼容开关

开关是插件配置的 `mode`，默认 `github`。逐条说清「默认行为不变」指什么、怎么验：

| 面 | GitHub 模式下的保证 | 怎么验 |
| --- | --- | --- |
| 启动检查 | `resolveDeployment` 签名与函数体不变（改名为内部 `resolveGithub` 后原样调用），错误码与顺序不变 | `tests/deployment.spec.ts` 现有断言不改，必须继续绿 |
| worker 环境 | `writeEnvironment`、`verifyEnvironment` 的 GitHub 分支逐字不变 | `tests/environment.spec.ts` 现有断言不改 |
| GitHub Source | 插件行为不变；`github.ts` 的 `environment`/`facts` 与十处读取改为经 `githubDeployment()` 收窄，GitHub 模式下取值路径不变；`github-pull.ts` 三个签名改成 `GithubDeployment` | GitHub 模式单测断言 `environment.values`/`facts` 输出与基线一致；`tests/deployment.spec.ts`、`tests/environment.spec.ts` 不改而绿 |
| Source 列表 | 本地 kind 只在 `mode: local` 时注册；全新 GitHub 安装的面板没有本地卡片 | 断言 `sources.instances()` 在全新 GitHub 安装不含 `local` |
| 主会话工具 | `orchestrator_request` 只在本地模式注册 | 断言主会话注册的工具集合不变 |
| 提示词 | `context.ts` 常量不变；模块级 `defaultPrompts()`/`builtInParts()` 默认 mode 为 `github`，GitHub 模式 compose 逐字不变；`tests/prompts.spec.ts` 的段名与内置文本断言不改 | compose 快照 + `tests/prompts.spec.ts` 不改而绿 |
| 数据 | 新表、新 KV 命名空间都不用；本地模式数据只在本地模式产生 | 不迁移 |
| bundle | 仓库的 `cordis.patch.yml` 不改，本地 kind 不进 bundle | `tests/bundle-patch.spec.ts` 不改 |
| 依赖与支撑版本 | 支撑 DSH `^0.2.2-rc.5`，engines 与 devDependencies 同步（cordis 4.1.0、schemastery 3.19.0 随该版本），GitHub 与本地两模式共用同一套依赖；子代理服务缺 `waitForTreeWork`/`listDescendants`/`interrupt` 时 `worker` 健康项带缺失名，不静默 | `pnpm list @deepseek-ai/dsh-subagent --depth 0` 报 0.2.2-rc.5；启动后 `GET overview` 没有缺 API 的 health problem |
| GitHub 源误启用 | 本地模式下 GitHub kind 在注册期被拒绝注册，并记录 `SetupProblem(githubSourceInLocalMode)`，部署页可见；kind 不注册，所以没有每轮红健康 | 真实 host 注册顺序四情形：无设置块（按默认启用）拒绝并出现在 `GET state.setup.problem`、`enabled:false` 注册、坏 config 降级后注册、完全不加载 GitHub 插件无问题 |

不能保证的三件事，写在这里而不是藏起来：

1. 切到本地模式再切回 GitHub 模式，提示词 revision 里的三段文本仍是切换前保存的那份（§9.3）。
2. 切回 GitHub 模式后，`settings.sources.local` 会留在设置里，`SourceRegistry.instances()` 的 orphaned 分支会把它作为 `installed:false` 的卡片列出（`src/sources/registry.ts:46` 至 `:49`，`src/app/views/sources.ts:34` 的 `sourceState` 为 `missing`）。第一版**无法移除**这个条目：`settings.sources` 只要还有该 id 就列出卡片，关闭、清空、留空三种操作都不删条目，设置层也没有移除分支（`src/app/settings.ts:130` 至 `:137`）。能做的只有忽略这张灰卡，写进部署文档的切换说明（R2 P2-8）。
3. `github.ts` 的 `environment`/`facts` 与十处读取、`github-pull.ts` 三个签名、`commands.ts` 三处读取不再是「代码不动」。GitHub 模式下行为一致，但代码行变了，所以「零改动」承诺只覆盖 `src/core/*`、`src/sources/kind.ts`、`src/sources/host.ts` 与 bundle 配置（§13.3）。

## 11. 测试计划

三层的判据不同：单测证明函数行为，集成证明「从一句话到一个真实分支」走得通，面板测试证明改配置不需要改组件。每层最后一栏写「删掉实现会不会红」。

### 11.1 单元

| 测试 | 断言什么 | 删掉实现会怎样 |
| --- | --- | --- |
| `localTrigger` 映射 | `source/threads/actor/human/addressed/channel/meta` 七个字段逐个断言；`meta.threadId` 存在且无 `topic` 键；`actor` 只来自配置 | 去掉 `addressed: 'direct'` 后 Gate 断言变红 |
| Trigger id 幂等 | 同参数两次同 id；改 request、thread、base 任一得不同 id | 改成随机 id，重复投递测试红 |
| Gate 通过 | 用 `settingsPolicy`（`src/policy.ts:167`）求值：强度 explicit、`basis.via === 'addressed'`；允许名单为空时不可受理且 reason 为 `not_a_member` | 允许名单为空时错误地受理 |
| `LocalRequests.submit` | 5 种状态各一条：accepted、delivered（追问，带被认领的工单）、queued（accept:false）、duplicate（有工单认领时返回那张工单）、refused（不在允许名单时返回结果而不是异常，并提示去面板补人） | 删 accept 分支，accepted 用例红；把 refused 改回抛异常，refused 用例红 |
| 追问不接单 | 先 accept 一条，再用同 thread 加新内容投递，断言 `delivered` 且 `ticket_id` 是原工单 | 去掉 `followupOwners` 判断，`engine.decide` 抛 `workerDecides`（`src/core/part.ts:34`），用例红 |
| `resolveLocal` 边界 | 8 个配置检查分支各一条（`localHubUnset` 到 `localAuthorInvalid`），其中 author 含三条：`authorName` 带换行、`authorName` 带 `]`、`authorEmail` 带换行；另外空 config 时 `LocalConfigSchema.parse({})` 成功、`SourceRegistry.resolve` 不抛（P0-1） | `hub` 改回必填后，空 config 用例红；放宽 author 检查则三条红 |
| 空 settings 面板接口 | `GET state`、`GET sources` 在 `settings.sources` 为空、本地 kind 已注册时不抛错（P0-1） | 不修 C21 的回退路径，两个接口 500 |
| `writeEnvironment` 本地分支 | 生成文件含 `useConfigOnly`、`[user] name`、`[user] email`、空 `[credential] helper`、LFS 段；不含 `credential.https://github.com.helper`；`gh` shim 执行返回码 1 | 留 GitHub helper 行，断言红；漏 `[user]` 段，集成里第一次 commit 失败 |
| `verifyEnvironment` 本地分支 | 正确时通过；把 `user.email` 改成别的值后抛 `localEnvironmentWrong` | 只写检查不实现，第二条红 |
| `local-git` 适配器 | `inspect`、`branchName`、`prepareTemplate('clone')`/`('worktree')`、`reviewChecks`、`baseSyncCommands`；用例用非默认的 `base: develop` 与 `branchPrefix: agent/`，硬编码 `main`/`ticket/` 的实现会红 | 模板与命令把默认值写死时，这一组红 |
| GitHub 源误启用（注册期守卫） | `mode: local` 下按真实注册顺序四种情形：无 GitHub 设置块（registry 视为启用）被拒绝注册且 `GET state.setup.problem` 是 `githubSourceInLocalMode`；`enabled:false` 注册；坏 config 被降为未启用后注册；不加载 GitHub 插件时无问题（P0-2） | 去掉守卫后，第一种情形 kind 被注册且没有 problem，用例红 |
| worker 工具集构造 | 无 GitHub 上下文时 `executorTools` 不抛，`pr_number` 被忽略，`orchestrator_report` 描述不含登录名（P0-3） | 保留 `host.github.deployment.github.login`，构造即抛 |
| 提示词 compose 路径 | 冷启动 `current()`（revision 0）返回的团队三段是本地文本；`sessions.ts` 用该 config 拼出的系统提示词不含 `github`、`pull request`、`PR`、`gh `；GitHub 模式的 compose 与**入库基线快照** `tests/fixtures/github-compose.json` 比较（快照按 `fa7e6aa` 的 store 设置与变量渲染），追加一句话就红（R2 P1-1、P3 修复笔） | 只改 `defaultPrompts()` 不改 `current()`，本地冷启动仍拿到 GitHub 三段，用例红；退回「自己和自己比」时，追加一句 GitHub 提示词不会红 |
| 两角色 handoff 互斥 | worker 的 handoff 文本不出现 `orchestrator_reply`，orchestrator 的 handoff 文本不出现 `orchestrator_report`；两个角色各读自己那份 `handoff-local-<role>.md`；两份都保留共享规则：model retry 诊断留在工单卡片的 `model_retry`，空 final 保留成功报告 | 把两份 handoff 合回一份、互相抄工具名、或分家时丢掉共享规则，用例红 |
| GitHub 模式不外露本地技能 part | `Prompts.parts()` 隐藏当前模式不注册的 skill part：GitHub 模式的 parts 表不含 `skill/local`，本地模式不含 `skill/github`。`tests/tools.spec.ts` 的 defaults parts 期望是**过滤后的表**（GitHub 模式少 `skill/local` 一行）；面板 fake 的 `GET prompts` 应用同一过滤，`panel-prompts` 期望同一张表，仓库里不再留 16 键的旧表——这是评审要求的行为变更，不是回归 | 不按 mode 过滤时，GitHub 模式会露出本地技能文本，用例红；面板 fake 不过滤时，期望表与真实视图对不上 |
| 技能注册元数据 | GitHub 模式的团队 `skills.local` 完整保留：正文取团队、description 取正文前 120 字、无 resourceBase（与基线一致）；本地模式取 `skills/dsh-superagent-local/SKILL.md` 的 frontmatter description 与 `skills/dsh-superagent-local` 的 resourceBase。注册元数据由导出的 `Sessions.skillRegistration` 生成，`bindSkills` 复用 | 把内置元数据漏进 GitHub 团队技能、或本地注册少了 resourceBase 时红 |
| 能力断言与后台停止 | 子代理服务缺 `waitForTreeWork`/`listDescendants`/`interrupt` 时构造抛 `UnsupportedDshError`，`worker` 健康项带缺失名，`stopWork` 不吞；工单结束时 `interrupt` 子孙当前 turn、按子会话 id 杀 shell 作业、`waitForTreeWork` 收敛，提前结束的子孙算成功，Activation 保留、worker Session 仍可收新子代理 | 把 API 换回旧名或吞掉停止错误时 `tests/background.spec.ts` 红、健康项缺名 |
| 提示词与技能按 mode 选 | 本地模式技能列表无 `github`、有 `local`；本地技能的描述与 `resourceBase` 与 GitHub 技能同形；配了 Feishu 时注册的技能正文不含 gh 用法（R2 P2-3、P2-6） | 不拆 cli，feishu 技能仍带 gh；漏 `sessions.ts` 的 bundled 判定，本地技能描述退化 |
| 词条覆盖 | `src/client/locales.ts` 的 `TEXT` 表里存在 `setup.<code>`（全部 `SETUP_PROBLEMS`）与 `problemSetupFix.<place>`（全部 place）；配对由 `TEXT` 的二元组类型保证，不再分语言各查一次（C29、P2-1） | 漏 `problemSetupFix.local`，面板显示原始 key |
| eval 读取按 mode 收窄 | 本地模式下 `orchestrator_eval_read` 的 schema 拒绝 `file`/`directory`；`resources.ts` 不注册 `github/…`（P1-6） | 不收窄，评估器读仓库时抛 TypeError |
| model-surface | 本地模式新增的工具 schema、描述、返回字段与技能文本不含 `\btopics?\b`（P2-5） | 用 `topic` 命名，模型面禁用词测试红 |
| 无 PR 终止态 | ready 报告且 `follows` 为空时工单结束为 `completed`（P2-9） | 引入 review 状态，断言红 |

### 11.2 集成（真实 git）

用 `tests/fixtures/host.ts` 的 DSH 宿主替身，加一个本地模式启动路径。夹具已经扩展（P1 修复笔）：`startRuntime(seed?, options)` 的 `options` 支持 `mode`、`kinds`（默认 `['feishu','github']`，按顺序模拟兄弟插件注册）与 `answers`（覆盖子进程 mock 的输出，本地模式的 `verifyEnvironment` 需要 `credential.https://github.com.helper` 返回空）；本地模式跳过 GitHub 模式的默认 settings 种子。守卫用例直接走真实注册顺序，不再用 `installed` 之类的替身：无 GitHub 设置块被拒、`enabled:false` 注册、坏 config 降级后注册、`kinds` 不含 github 时无问题。

1. 在临时目录 `git init --bare hub.git`，推一个初始提交到 `main`（用 `tests/fixtures/git.ts:8` 的 `gitEnv` 与真实 git）。
2. 以 `mode: local` 启动宿主，`settings.sources.local.config` 指向该裸仓，允许名单里有测试用户，作者配置为 `Local Bot <bot@local>`。
3. 调 `orchestrator_request`，断言：返回 accepted、工单建起来、`execution.directory` 等于 `<root>/<name>`。
4. 用同一份 prepare 模板（A）与同一执行环境直接真实执行 `sh -c`（不经过 DshExecutor 的 launch 路径；执行器侧只做代码核对），断言目录存在、`git -C <目录> rev-parse --abbrev-ref HEAD` 是 `ticket/<name>`，且 `git config --get user.email` 等于配置值（P0-4）。后续项：集成夹具改用真实 subprocess（或复用 DshExecutor 的 launch）来覆盖执行器侧写路径，当前只覆盖模板与环境两条。
5. 用假 worker 替身在工单目录里改一个文件、commit、`git push origin HEAD`，断言 `git -C <hub> rev-parse "refs/heads/ticket/<name>"` 能解析，且 `git -C <hub> log --format='%an <%ae>'` 等于 `Local Bot <bot@local>`。
6. 用同 thread 再投递一条追问，断言宿主把输入投给了原工单的 Session（`tests/fixtures/host.ts` 记录 delivery）。
7. 重启宿主（同一个 stateDir），再投一次完全相同的 `orchestrator_request`，断言返回 duplicate 且没有第二条工单。
8. 让假 worker 报 ready，断言工单状态变 `completed`、没有 `person/review` 阶段、主会话收到 `worker_report` relay（P2-9）。

把 `localTrigger` 的 `channel` 去掉，第 6 条的 relay 断言会红；把 prepare 模板写错，第 4 条会红；把 `[user]` 段漏掉，第 5 条会红。

### 11.3 面板

| 测试 | 断言 | 删掉实现会怎样 |
| --- | --- | --- |
| `tests/panel-source.spec.tsx`（改既有文件） | 本地 kind 的 7 个可编辑字段与 4 个 `fact` 字段（`localHub`、`localBase`、`localOperator`、`localUpstream`）都渲染；facts 值与配置一致，未填 upstream 显示「未填」；注册期问题在 Source 卡优先于部署失败显示（`views/sources.ts` 的优先级），并显示 `problemSourceRegistrationFix` 提示、不给「重新检查」按钮 | 删掉 `fields`、漏一个 fact、或把优先级改回部署优先时红 |
| `tests/panel-deployment.spec.tsx`（改既有文件） | 本地模式显示 hub、upstream、base、operator 四行；GitHub 模式仍显示 repository、agent、feishu，形状与基线一致 | 去掉 mode 分支后本地显示成 GitHub 三行 |
| `tests/panel-local.spec.tsx`（新） | 两类问题用两个不同的失败对象：部署失败 `localHubUnset`、注册期 `githubSourceInLocalMode`，断言 overview 两行、两套文案（`problemSourceRegistrationFix` 与 `problemSetupFix.local`）、注册期无「重新检查」按钮；空配置走真实 `settingsView` 而不是 fake API：`GET state` 200（有 `mode`、`accounts` 为 null、`deploymentProblem` 是 `localHubUnset`）、`GET sources` 200（本地卡 installed 且 enabled）、`GET settings` 200（hub 空、7 个 restart 键）；中英两份 deployment 与 Setup 词条齐全 | 两个失败填同一对象、改坏拆分、或空配置绕过 `settingsView` 时红 |
| 空 settings 冒烟 | `GET state`、`GET sources` 返回 200，本地卡片存在且 `enabled` 为真、`config.hub` 为空串 | C21 未处理时 500 |
| `tests/panel-prompts.spec.tsx`（改既有文件） | 团队技能叫 `local` 时**两种模式都显示警告**，文案按模式选：GitHub 模式「团队文本优先，但保存会拒绝，请改名」（`promptReservedSkillsGithub`），本地模式「内置技能优先，团队同名片被忽略，请改名」（`promptReservedSkillsLocal`）；`GET prompts` 带 `localMode`，面板据此选文案；GitHub 模式的 parts 期望是过滤后的表（无 `skill/local`） | 删掉保留名检测、只显示一种文案、或把过滤去掉时红 |

技能注册元数据的用例在 `tests/local-prompts.spec.ts`：GitHub 模式团队 `skills.local` 取团队正文、正文派生的 description、无 resourceBase；本地模式取 `SKILL.md` 的 frontmatter description 与 `skills/dsh-superagent-local` 目录。两条与 §11.1 的注册元数据一行对应。

另外两条 P2b 的测试要求，写在表外：`tests/local-tools.spec.ts` 从真实的 `orchestrator_read` schema 读资源列表并执行一次 `github/…` 读，验证 `readTool` 把 mode 传给资源读取，硬编码 `'github'` 会红；`docs/007-architecture.md` 的 Tests 表按实际分工记，`panel-source` 记本地卡片字段与 facts，`panel-local` 记两类问题、空配置与词条（实现方已改 007，设计这边只记分工）。

### 11.4 真假判据与负向对照

每条关键测试都要做一次「删掉实现看红」的对照，把结果写进提交信息或测试注释。至少这 9 条：

1. 去掉 `addressed: 'direct'`：Gate 与 accept 用例红。
2. 去掉 `followupOwners` 判断：追问用例红（`workerDecides`）。
3. 去掉本地 `[user]` 段：集成第 5 条红（commit 或作者断言失败）。
4. 去掉 `gh` 失败 shim：`writeEnvironment` 测里「gh 返回码 1」红。
5. 去掉 `skills()` 的 mode 分支：本地技能列表与 compose 禁用词两条红。
6. 去掉 `problemSetupFix.local` 词条：面板用例红。
7. 去掉注册期守卫：本地模式下 GitHub kind 被注册且 `GET state.setup.problem` 为空，「无设置块被拒」用例红（P1 修复笔已实做一次）。
8. 把 `authorName` 的换行检查放行：`resolveLocal` 边界里 author 那条红，且错误会晚到 `worker-gitconfig` 变成 `environmentFailed`。
9. 把子代理 API 换回旧名（`waitForTreeWork`、`listDescendants`、`interrupt` 任一个）：`tests/background.spec.ts` 的停止与能力断言红。这条把依赖版本漂移固化成回归点。

### 11.5 手工验收（不进自动测试）

- 模板 B 在临时裸仓上跑一遍，四条一起验（R3 N5）；P1 阶段只做模板文本与 §8.2 的逐字对照断言，本节四条按 §12 仍在 P3 跑：
  1. 建缓存、`fetch`、`worktree add`；断言 `git -C <工单目录> rev-parse --abbrev-ref HEAD` 是 `ticket/<name>`。
  2. 工单目录里 commit 后 `git push origin HEAD:refs/heads/ticket/<name>` 成功，hub 上出现该分支（`git -C <hub> rev-parse --verify refs/heads/ticket/<name>`）。
  3. hub 的 base 前进后，第二个工单的 prepare 仍能取到新 base：清掉或复用缓存，`fetch` 后第二个 worktree 的起点是新的 base 提交（比对 `git rev-parse` 的前 12 位）。
  4. 工单目录里 `git fetch origin` 成功，不出现 `refusing to fetch into branch`；随后 `git rebase origin/<base>` 成功。
- 从操作者视角走一遍首启：改 profile、重启、面板填 hub、保存、允许名单、提需求（§7.8 的六步）。
- 从 review 到手动 push：按 §8.5 的六项检查在一个真实小仓上走一遍。

### 11.6 不做的验证

- 不用真实上游仓库跑 push。这一步在人的机器上、用人的凭据。
- 不测真实 DSH WebSocket 面板渲染，面板测试用 jsdom 替身（现有 `tests/panel-*.spec.tsx` 的方式）。
- 不测大仓性能。模板 B 只做一次手工验收，没有性能断言。

## 12. 分阶段实施与验收条件

5 个阶段，与 §15.1 的 6 个提交一一对应：P0 是提交 1，P1 是提交 2 与 3，P2 是提交 4，P3 是提交 5，P4 是提交 6。每阶段的交付里都包含它自己那几行 `docs/007-architecture.md` 的表，因为 `tests/docs.spec.ts:58`、`:63` 双向强制文件与表一一对应；把表押到最后一阶段，从 P1 起 `pnpm vitest run` 就必红（R1 P1-2、R2 P1-3）。每阶段的验收命令都是本阶段定向用例加 `tests/docs.spec.ts`，全量放到 P4。

### P0：文档与结构（提交 1）

- 交付：`docs/local-mode-design.md` v3；第 19 节处理对照覆盖 R1 的 20 条与 R2 的 13 条。
- 不做：任何代码改动；不改 007。
- 验收条件：v3 存在；第 19 节每条意见都有落点；与改造图的两处偏离有理由；仓库里只有这一份方案。
- 验收命令：`git status --short` 只显示本文件；人工核对第 19 节的节号存在。

### P1：适配器、类型与 worker 环境（提交 2、3）

- 交付：
  - `src/infra/local-git.ts` 与适配器单测（提交 2）。
  - `src/deployment.ts`：`Config.mode`、单一 `Deployment` 接口（可选 `repository`/`github`/`local`）、`LocalHub`（含 `baseSha`）、`LocalConfigSchema`、`resolveGithub`/`resolveLocal`、`resolveDeployment` 签名不变、收窄辅助 `githubDeployment()`。
  - `src/index.ts` 读 `config.mode` 传给 `Runtime`；`SetupHost` 只加 `mode`；`Runtime` 给 `SourceRegistry` 注入按 mode 的注册期守卫，拒绝 GitHub kind 时记录 `SetupProblem(githubSourceInLocalMode)` 并经 `Runtime.setupProblem` 透出；`src/app/setup.ts` 按 mode 分派 `resolve()` 与 `checkAccounts`；`src/setup.ts` 的 place 与 9 个错误码。
  - `src/infra/environment.ts` 的本地分支（`[user]` 段、`gh` 失败 shim、`verifyEnvironment` 本地断言）。
  - `src/sources/github.ts` 的十处读取、`src/sources/github-pull.ts` 三个签名、`src/sources/github-channel.ts` 的读取、`src/infra/commands.ts` 的 getter 与 `:76`/`:85` 两处 `github.cli` 读取改成 `githubDeployment()`，让可选字段下 typecheck 通过（R2 P0-1、R3 N1）；`tests/fixtures/deployment.ts` 的 `testDeployment` 补 `mode`。
  - 词条与编译期回退（实施提交 3 的实际范围，补进清单以免对账误判）：`src/client/locales.ts` 的 10 个 setup 词条、`src/app/http.ts` 的非 GitHub `accounts`、`src/app/tools/executor.ts` 的中性文本回退、`src/sources/github-channel.ts` 的收窄。
  - 007 表补 `src/infra/local-git.ts`、`tests/local-deployment.spec.ts`、`tests/local-git.spec.ts`。
- 不做：完整的面板改造（部署页本地四行与 `stateView` 本地事实）、提示词。
- 验收条件：`resolveLocal` 边界、空 settings、`checkAccounts` 分派、`writeEnvironment`/`verifyEnvironment` 本地分支、词条覆盖、误启用注册期拒绝各组绿；`tests/deployment.spec.ts`、`tests/environment.spec.ts` 一字未改而绿；适配器单测绿（§11.1 中对应行）；模板 B 在 P1 只验 `prepareTemplate('worktree')` 的返回文本与 §8.2 逐字一致，四条手工验收仍按 §11.5 在 P3 跑（排序不变）。
- 验收命令：`pnpm typecheck && pnpm vitest run tests/local-deployment.spec.ts tests/local-git.spec.ts tests/deployment.spec.ts tests/environment.spec.ts tests/docs.spec.ts`。

### P2：本地入口、启动链与面板（提交 4）

- 交付：
  - `src/sources/local.ts`、`local-channel.ts`、`src/app/local.ts`、`orchestrator_request`、`Runtime` 注册与 `toolHost.local`、`toolHost.github` 可选。
  - 完整 P0-3 中性化：`src/app/tools/executor.ts` 的可选 `github` 上下文与 `readPull` 分支（中性文本回退已在 P1）；`src/app/assessment.ts` 的 `EvalReadSchema` 按 mode 出变体，`src/app/tools/main.ts` 用 `.omit()` 收窄（R2 P2-7 的归属）。
  - 面板与资源：`stateView` 的 mode 与本地事实、部署页本地四行与 `deploymentLocal*` 词条（setup 词条已在 P1）；`examples/profile.cordis.patch.yml` 本地示例。
  - P2b 已收：`src/app/resources.ts` 的本地资源过滤（本地模式不注册 `github/…`），以及 `stateView` 的 `deploymentProblem`/`sourceProblem` 面板消费方、`problemSourceRegistrationFix` 文案与 `POST setup/check` 的注册期响应。
  - 测试替身与用例：`tests/panel-source.spec.tsx`、`tests/panel-deployment.spec.tsx`、`tests/panel-local.spec.tsx`、`tests/local-source.spec.ts`、`tests/local-request.spec.ts`、`tests/local-tools.spec.ts`、`tests/local-hub.spec.ts`（`tests/fixtures/host.ts` 的 `mode`/`kinds`/`answers` 已在 P1 扩展）。
  - 007 表补本阶段新增的 src 与 spec。
- 不做：提示词本地化、hub 的真实 prepare（集成里仍用 `mkdir` 占位，真实分支在 P3）。
- 验收条件：§11.1 里入口、幂等、worker 工具集构造、eval 读取收窄、词条覆盖各组绿；§11.2 第 1、2、3、6、7、8 条绿；§11.3 空 settings 冒烟与本地卡片绿；GitHub 模式现有测试一行未改而绿。
- 验收命令：`pnpm typecheck && pnpm vitest run tests/local-*.spec.ts tests/panel-local.spec.tsx tests/panel-source.spec.tsx tests/panel-deployment.spec.tsx tests/docs.spec.ts`。

### P3：hub 执行、交付与提示词（提交 5）

- 交付：
  - `LocalGit.prepareTemplate()` 的两套模板（A 默认、B 修正版）与 §11.5 的模板 B 手工验收。
  - 13 个本地提示词与技能文件、`cli.md` 拆分（`cli-github.md` 新增）、`context-local.ts`、`context.ts` 一行、`prompts.ts` 的 mode 贯穿与 `defaults()`/`parts()`/`current()`、`http.ts` 与 `resources.ts` 的消费点、`skill-files.ts` 与 `sessions.ts` 的本地技能注册。
  - `executor/dsh.ts` 文案中性化。
  - 测试：`tests/local-prompts.spec.ts`、`tests/local-locales.spec.ts`；007 表补这些 spec。
- 不做：docs 003/004/006 的成文（P4）。
- 验收条件：§11.2 第 4、5 条绿（真实 prepare 与分支进 hub、作者提交）；本地冷启动 compose 不含 PR 词；GitHub compose 快照与 `tests/prompts.spec.ts` 不改而绿；模板 B 手工验收通过。
- 验收命令：`pnpm typecheck && pnpm vitest run tests/local-*.spec.ts tests/prompts.spec.ts tests/docs.spec.ts`；手工跑模板 B。

### P4：文档收尾（提交 6）

- 交付：`docs/003-execution.md`、`004-prompts.md`、`006-deployment.md`、`007-architecture.md` 的成文与最终表；`docs/002-authorization.md` 若需提及本地 Source 的说法也在此阶段。
- 验收条件：`tests/docs.spec.ts` 全绿（新文件全部进表、编号文档连号）；本地模式与 GitHub 模式各做一次手工冒烟（§11.5 后两项）。
- 验收命令：`pnpm check`（typecheck、test、build 三个脚本，见 `package.json`）。

每阶段结束都要求「GitHub 模式的现有测试不改而绿」。P1 先把类型、部署解析与环境做完（R2 P1-3 的「先类型后实现」），P2 的入口才能单独 typecheck；`src/app/tools/executor.ts` 的 P0-3 修复放在 P2（提交 4），因为 worker 工具集只有入口存在后才构造。007 表按提交增量补，不集中到最后一笔。

## 13. 模块化：三层改动分级

### 13.1 判据

按「上游改同一个文件时，我们的改动会不会和它抢同一段文字」分三层：

- 第一层：新增文件。上游不新增同名文件就永不相遇，冲突概率接近 0。
- 第二层：在既有结构里加固定的少量内容，比如联合类型多一个成员、配置对象多一个键、注册表多一个元素、工具数组多一项。上游改到同一行才冲突，且冲突内容是「两边都留」。
- 第三层：必须改既有函数的控制流，或在既有函数里分支。冲突必须读懂两边再重写，是真正需要人工的地方。

这条判据只看「改动会不会落在同一段文字上」，不看改动行数。一行改在函数体中间，比新增一个 300 行文件危险。

### 13.2 三层清单

| 文件 | 层 | 为什么只能这样 | 上游碰到时怎么重放 |
| --- | --- | --- | --- |
| `docs/local-mode-design.md` | 1 新增 | 文档，不参与编译 | rebase 原样保留；上游新增同名文档时改文件名 |
| `src/infra/local-git.ts` | 1 新增 | 纯函数加接口，只依赖 node 内置模块（§14.3） | 原样保留 |
| `src/sources/local.ts`、`src/sources/local-channel.ts` | 1 新增 | 新 Source kind 与它的 Channel，不改 `src/sources/kind.ts` | 原样保留；上游新增同名 kind id 时改名 |
| `src/app/local.ts` | 1 新增 | 请求服务的实现，挂在既有 Engine 与 Store 上 | 原样保留 |
| `src/app/context-local.ts` | 1 新增 | 本地提示词文本的加载，避免把 `context.ts` 的常量改成函数（D4） | 原样保留 |
| `prompts/*-local.md`（11 个）、`prompts/cli-github.md`、`skills/dsh-superagent-local/SKILL.md` | 1 新增 | 本地提示词、拆出的 gh 用法、本地技能（§9.1） | 原样保留 |
| `tests/local-*.spec.ts`、`tests/panel-local.spec.tsx` | 1 新增 | 新用例尽量放新文件（§9.1 的提示词、入口、集成、词条） | 原样保留；上游改行为导致断言过期时，先跑上游测试再改我们的 |
| `src/deployment.ts` | 2 为主，1 处属 3 | `Config` 加 `mode`、`SETUP_FIELDS` 加一行、加 `LocalConfigSchema`/`LocalHub`，这些是插入；`resolveDeployment` 拆出 `resolveGithub` 并保留原签名，另加 `resolveLocal`，这一处动既有函数体。按 mode 选择入口不在这里，在 `src/app/setup.ts` 与 `checkAccounts`（§7.3） | 插入按并集；`resolveDeployment` 先取上游整段移入 `resolveGithub`，原函数只剩一行转调，不重排上游行 |
| `src/setup.ts` | 2 | `SetupPlace` 联合加 `'local'`，`SETUP_PROBLEMS` 加 9 个键 | 并集；键顺序不影响行为 |
| `src/app/setup.ts` | 3 | `Setup.resolve()` 按 mode 选解析器、`checkAccounts` 按 block 分派，两处都在既有函数体里；误启用断言已移走，不在这里 | 取上游新函数体，把两处作为外层分支插入，GitHub 路径保留上游原文 |
| `src/sources/registry.ts` | 3 | 构造函数加可选 guard 参数，`register` 在 kind 生效前调用；不传 guard 时行为与基线一致 | 取上游构造函数与 `register`，前置守卫作为生效判断的最前一行 |
| `src/app/runtime.ts` | 2 为主，2 处属 3 | 注册本地 kind、`toolHost` 加 `local` 字段与可选 `github`、`links()` 与 `pullEndNotices` 按 mode 守卫 | 注册与字段按并集；守卫取上游行再包 if |
| `src/app/tools/main.ts` | 3 | `MainToolsHost` 加字段、`mainTools` 加一项、`orchestrator_eval_read` 的 schema 按 mode 收窄，第三处在既有工具定义里 | 数组与字段按并集；eval 读取的 schema 先取上游再包 mode 判断 |
| `src/app/tools/executor.ts` | 3 | `pr_number` 描述与 `readPull` 分支按 mode 中性化，`github` 上下文改可选，都在既有工具定义里 | 取上游工具定义，把描述与 `readPull` 调用包成条件 |
| `src/app/prompts.ts` | 3 | mode 贯穿 `builtInParts`/`builtIn`/`promptParts`/`composePrompt`；`skills()`、`composeSkill()`、构造函数；`current()` 改走 `defaults()`；新增 `defaults()`/`parts()`。`PART_KEYS` 只加 `skill/local` | 先取上游版本，再逐处加回 mode 参数与分支；GitHub 默认路径逐字保留 |
| `src/app/context.ts` | 2 | 只在 `sourceSkills` 对象加一个 `local` 键，类型放宽；四个角色常量保持不动 | 并集；`local` 键追加在对象末尾 |
| `src/app/http.ts` | 2 | `StateView` 加本地模式的 `mode`、本地事实、可选 `deploymentProblem`（setup 自身失败）与可选 `sourceProblem`（注册期拒绝）；`problem` 保持合并行；提示词页的 `defaults` 改读宿主方法 | 并集；字段与调用加在末尾 |
| `src/app/resources.ts` | 3 | `prompts` 的 Pick 加两个方法、`github/…` 资源按 mode 不注册（Resources 数组与路由表两处） | 取上游数组，把 github 项包成条件；Pick 加字段名 |
| `src/app/assessment.ts` | 2 | `EvalReadSchema` 按 mode 出变体（R2 P2-7：admission 文本在 `prompts.ts`/`context-local.ts`，不在这里） | 并集；schema 加一个变体，读仓库分支保留 |
| `src/sources/github.ts` | 3 | `environment`/`facts` 按 mode 收窄，另外十处读取改走 `githubDeployment()`（R2 P0-1） | 取上游函数体，在入口加一次收窄，GitHub 路径保留原文 |
| `src/infra/environment.ts` | 3 | `writeEnvironment` 与 `verifyEnvironment` 内部按 mode 写不同内容，都在既有函数体里 | 先取上游函数体，把本地分支作为外层 if 插在最前，GitHub 路径保留上游原文 |
| `src/executor/dsh.ts` | 3 | `RESUMED`、`RETRIED` 两个常量文案去掉 PR 依赖 | 取上游文案，只替换提到 PR 的半句；上游删了这两个常量就跟随新机制 |
| `src/client/deployment.tsx` | 2 | 部署页按 mode 显示不同行，一处渲染分支 | 取上游 JSX，包一层 mode 判断 |
| `src/client/locales.ts` | 2 | `TEXT` 表加键；每个键是 `[zh, en]` 二元组，配对由类型保证（C29） | 并集；一条键一行，不用分两次加 |
| `src/infra/commands.ts` | 3 | `repository` getter 与 `:76`、`:85` 的 `deployment.github.cli` 改走 `githubDeployment()` | 取上游三处，外面各包一次收窄 |
| `src/sources/github-pull.ts` | 2 | 三个函数入参改成 `GithubDeployment` | 并集；只换类型，函数体保留 |
| `src/sources/github-channel.ts` | 3 | 读 `repository`/登录名处加一次 `githubDeployment()` 收窄 | 取上游三行，外面包一次收窄 |
| `src/app/skill-files.ts` | 2 | `bundledSkills` 加 `local: load('local')` | 并集；对象加一个键 |
| `src/app/sessions.ts` | 3 | `:320` 的 bundled 判定加 `'local'` | 取上游三元判断，改成集合包含判断 |
| `prompts/cli.md`、`prompts/cli-github.md` | 2 与 1 新增 | 通用读法与 gh 用法拆开；`skill/github` 拼两者，`skill/feishu` 只拼通用段（R2 P2-3） | 并集；`cli-github.md` 是新增文件 |
| `skills/dsh-superagent-feishu/SKILL.md` | 2 | 把 PR 提法改成 issue、merged forwards 改成 forwarded bundles，本地禁用词扫描才扫得干净（P3 的共享改动） | 并集；只改措辞，技能结构不动 |
| `src/index.ts` | 2 | 读出 `config.mode` 传给 `Runtime`（`Machine` 不加字段，C28） | 并集；构造参数加一个 |
| `tests/fixtures/deployment.ts` | 2 | `testDeployment` 的返回值补 `mode: 'github'`，否则提交 3 起类型不成立 | 并集；加一个字段 |
| `tests/fixtures/host.ts` | 3 | 本地模式启动路径、`verifyEnvironment` 的本地 mock、kind 注册按 mode（R2 P2-5） | 取上游夹具，按 mode 分支，GitHub 路径不变 |
| `tests/panel-source.spec.tsx`、`tests/panel-deployment.spec.tsx` | 2 | 既有面板 spec 增加本地断言（R2 P2-5） | 并集；新增用例块追加在文件末尾 |
| `examples/profile.cordis.patch.yml` | 2 | 增加本地模式示例（`mode: local` 与禁用 GitHub 插件那行） | 并集；示例块追加在文件末尾 |
| `docs/003-execution.md`、`004-prompts.md`、`006-deployment.md` | 1 段为主 | 新增小节，不改原有段落 | 新小节追加在对应章末尾 |
| `docs/007-architecture.md` | 3 | Modules 与 Tests 两张表被 `tests/docs.spec.ts:58`、`:63` 强制，必须与文件一一对应 | 表格行并集，我们的行追加在表末，不插入既有行之间 |

第三层的最小改动以「一个既有函数内加一段分支」为上限。`deployment.ts` 里 `resolveDeployment` 拆出 `resolveGithub` 是一处既有函数体改动，但只是一次改名加一行转调：它不承担按 mode 分派，分派在 `src/app/setup.ts` 与 `checkAccounts`（§7.3），所以整份 `deployment.ts` 落在提交 3（§15.1），冲突时整笔重做。

### 13.3 零改动承诺与检查命令

模块化能不能成立，不看文档怎么写，看这三条能不能用命令证明：

```sh
# 1) 领域核心零改动
git log --format= --name-only upstream/main..HEAD -- src/core

# 2) Source 接口零改动：不加字段、不加方法
git log --format= --name-only upstream/main..HEAD -- src/sources/kind.ts src/sources/host.ts

# 3) 打包与 bundle 配置零改动（package.json 只看依赖段，见下）
git log --format= --name-only upstream/main..HEAD -- cordis.patch.yml tsdown.config.ts
```

三条命令输出都为空，再加上 `package.json` 只动依赖段，才算「核心不动、本地模式是一个前端」。`package.json` 不在零改动范围内：支撑版本升到 DSH `^0.2.2-rc.5` 时 `dependencies`/`devDependencies`/`engines` 要跟着改（cordis 4.1.0、schemastery 3.19.0 随该版本），`exports`、`scripts` 与 bundle 配置不动；用 `git diff upstream/main..HEAD -- package.json` 人工确认只动这几段。用 `upstream/main..HEAD` 而不是 `8c32a9d...HEAD`：后者在 rebase 之后会把上游从分叉点到 `upstream/main` 对同一批文件的改动算成我们的（R2 P2-1，本机 `/tmp` 复现）。`git log --format= --name-only` 只列我们这一侧提交碰过的路径，含义与承诺一致。rebase 前基线快照（§15.2）仍用 `8c32a9d...HEAD`，两处判据的用途不同。

任何一条出现文件，说明设计被实现带偏：要么改实现，要么把这条承诺正式作废并在本文档里写清。

`src/sources/host.ts` 也承诺不改，是因为本设计不需要给 `SourceContext` 加投递方法：relay 走 `createLocalKind(host)` 的构造参数（§5.5）。`SourceHost` 也不加 `mode`：GitHub Source 的处置走 profile 禁用加 Runtime 注入到 `SourceRegistry` 的注册期守卫（§7.3），守卫在 Runtime 侧拿 mode，插件代码不知道 mode。

**不是承诺的文件**：`src/sources/github.ts` 改十处读取、`src/sources/github-pull.ts` 改三个签名、`src/infra/commands.ts` 改三处读取（R2 P0-1、R3 N1）、`src/sources/registry.ts` 加构造参数与 `register` 前置守卫（P0-1 修复笔），`src/app/views/*` 与 `src/client/*` 要加面板分支。这几处不属于零改动承诺，写在这里避免误读。

三条承诺的代价：本地 kind 由 `Runtime` 构造注册，不是独立的 Cordis 插件，写法与 github、feishu 不一致；`github.ts` 的 mode 收窄改变了一个既有文件。换来的是 bundle 配置、领域核心、Source 接口都不动，GitHub 模式的安装字节不变。

## 14. 本地 git 管理前端

### 14.1 它不是什么

它不是后台服务，也不接管执行期的 git。执行期的 git 由 worker 在自己的工单目录里跑，命中 prepare 模板与提示词。这个模块只做四件事：判断 hub 是否可用、算分支名、产出人 review 用的命令、产出 hub 同步的命令。所有函数是纯函数或「只读 git」的校验函数。

这条边界是刻意的。如果把「建工单分支」「推 hub」也塞进来，Executor 就得反过来依赖它，而 Executor 目前在 `src/executor/dsh.ts:254` 用 `sh -c` 跑用户配置的 prepare 命令，对仓库布局一无所知。这个「一无所知」是扩展性来源：换一种仓库布局只改配置，不改代码。

### 14.2 接口

```ts
// src/infra/local-git.ts
export interface GitRunner {
  (argv: string[], cwd: string): Promise<string>   // 失败时抛错；成功返回 stdout
}

export interface LocalGitConfig {
  hub: string
  base: string
  branchPrefix: string
}

export interface LocalGit {
  /** 裸仓与 base 分支的状态；只读，供部署校验映射成 SetupError */
  inspect(): Promise<{ bare: boolean; baseSha: string }>
  /** 工单分支名，规则只有这一处 */
  branchName(ticketName: string): string
  /** 默认 prepare 脚本；用环境变量，不把工单名写死 */
  prepareTemplate(variant?: 'clone' | 'worktree'): string
  /** 人 review 时执行或核对的命令，带判据；只产出，不执行 */
  reviewChecks(ref: { base: string; branch: string; authorName: string; authorEmail: string }):
    { argv: string[]; expect: string }[]
  /** 把上游更新带进 hub 的命令；只产出，不执行 */
  baseSyncCommands(upstreamUrl: string): string[][]
}

export function hubGit(config: LocalGitConfig, run: GitRunner): LocalGit
```

三点说明：

- `GitRunner` 由调用方注入。部署校验时用 `src/deployment.ts:73` 的 `workerProbe` 那套子进程；测试时注入假函数。模块本身不 import `Commands`、不 import Cordis，也不读 `process.env`。
- `inspect()` 返回普通数据，不抛 `SetupError`。错误码到人话的映射留在 `resolveLocal`，因为 `SetupError` 属于部署层。这样模块不依赖部署层，是叶子。
- `reviewChecks` 与 `baseSyncCommands` 只产出 `argv`，不执行。本文档 §8.5 与 §8.1 已经定了推上游、改 hub 都是人的动作（D3）；模块产出命令给人复制或给面板将来做按钮。

`prepareTemplate()` 返回的脚本只用环境变量（`$DSH_SUPERAGENT_LOCAL_HUB`、`$DSH_SUPERAGENT_LOCAL_BASE`、`$DSH_SUPERAGENT_LOCAL_BRANCH_PREFIX`、`$DSH_SUPERAGENT_NAME`），不写死路径与工单名，原因见 §5.8：分支名要用的工单短名在接单时才确定。`variant: 'worktree'` 返回 §8.2 的模板 B（修正版），文档里的脚本与函数返回必须逐字一致，避免两处漂移。

### 14.3 依赖方向

```
src/infra/local-git.ts          ← 只依赖 node:fs / node:path
        ↑
src/deployment.ts               （部署校验：inspect 的结果映射成 SetupError）
        ↑
src/app/setup.ts → resolveLocal

src/sources/local.ts  →  src/deployment.ts（配置类型），不 import local-git
src/executor/dsh.ts   →  不 import 任何本地 git 模块
src/core/*            →  不 import 任何本地 git 模块
```

三条规则：

1. **它不能放在 `src/sources/` 下。** `src/sources/github.ts:5` 已经 `import { GithubAccountsSchema } from '../deployment.ts'`；如果本地 git 模块也放在 `sources/` 下并需要 `LocalConfigSchema`，`deployment.ts` 反过来 import 它就形成环。放 `src/infra/` 则依赖单向：`deployment.ts → infra/local-git.ts`。
2. **Executor 不能依赖它。** prepare 是 `sh -c` 一段脚本（`src/executor/dsh.ts:247` 的 `prepareDirectory`），执行器只负责在父目录、带环境变量跑这段脚本。一旦执行器直接调这个模块，用户自定义 prepare 模板的能力就没了。
3. **Source 不能依赖它。** `src/sources/local.ts` 只把 hub、base、upstream、branchPrefix、作者两项做成环境变量（§5.8）。它不需要知道 git 怎么校验。

第 3 条有一处重复要承认：分支名规则「前缀加短名」出现在两个地方——模块的 `branchName()` 和提示词里那句 `<branchPrefix><$DSH_SUPERAGENT_NAME>`。重复只有字符串拼接这一层，前缀本身来自同一份配置。若以后规则变复杂（比如按工单类型分目录），就把完整分支名做成由执行环境注入的变量，不再让提示词拼接。

### 14.4 扩展点

- **目录投递 / CLI Source**：它们需要的 git 能力与本地 Source 相同，直接复用 `hubGit(config, run)`。
- **第二个 hub**：`LocalGitConfig` 是值对象，`hubGit` 每份配置一个实例。代价是本地 Source 的配置要能表达多实例，而 `SourceRegistry` 的实例按 kind id 区分（`src/sources/registry.ts:45`），一个 kind 一个实例。要做多 hub 得先扩这里，第一版不做（§17.3）。

## 15. 上游 rebase 的固定流程

### 15.1 提交怎么拆

按依赖顺序拆成 6 个提交：先只新增的适配器，再类型与部署解析，然后入口、提示词、文档；顺序也与 §12 的阶段对应。每个提交都必须能单独 typecheck 通过，且不改变 GitHub 模式的现有行为；每笔的自检命令都带 `tests/docs.spec.ts`，007 表按笔增量补。

| 序 | 提交 | 内容 | 层 | 自检 |
| --- | --- | --- | --- | --- |
| 1 | `docs(local): local mode design v3` | 本文件 | 1 | 无代码 |
| 2 | `feat(local): hub git adapter` | `infra/local-git.ts`、`tests/local-git.spec.ts`、007 表增量 | 1（无生产调用点） | `pnpm typecheck && pnpm vitest run tests/local-git.spec.ts tests/docs.spec.ts` |
| 3 | `feat(setup): deployment mode and local checks` | `deployment.ts`（`mode`、单一 `Deployment`、`LocalHub`、`LocalConfigSchema`、`resolveGithub`/`resolveLocal`、`githubDeployment()`）、`index.ts`、`runtime.ts`（mode 参数与 `SetupHost`、注册期守卫注入与 `SetupProblem` 透出）、`setup.ts`、`sources/registry.ts`（构造参数加可选 guard，`register` 前置守卫）、`app/setup.ts`（分派、`checkAccounts`）、`sources/github.ts` 与 `github-pull.ts` 与 `commands.ts` 的收窄、`infra/environment.ts` 本地分支；`tests/fixtures/deployment.ts`（`testDeployment` 补 `mode`）、`tests/fixtures/host.ts`（`startRuntime` 加 `mode`/`kinds`/`answers`，本地模式跳过 GitHub 种子）、`client/locales.ts`（10 个词条：9 个 `setup.local*` 加 `problemSetupFix.local`；`TEXT` 是字面量键类型，词条不落则 setup 码的 typecheck 过不了）、`app/http.ts`（`setupView` 在非 GitHub 模式先让 `accounts` 返回 null，否则部署页读不存在的字段）、`app/tools/executor.ts`（缺失登录名时 `pr_number` 描述用中性文本回退，构造期不再直接读必填字段）、`sources/github-channel.ts`（可选字段后读 `repository` 与登录名处编译报错，用一次 `githubDeployment()` 收窄）、测试 `local-deployment.spec.ts`；007 表增量 | 2 + 3 | `pnpm typecheck && pnpm vitest run tests/local-deployment.spec.ts tests/deployment.spec.ts tests/environment.spec.ts tests/docs.spec.ts` |
| 4 | `feat(local): local source, request tool, worker startup` | `sources/local.ts`、`local-channel.ts`、`app/local.ts`、`runtime.ts` 注册与 `toolHost`、`tools/main.ts`、`tools/executor.ts`（可选 `github` 上下文与 `readPull` 分支；中性文本回退已在提交 3）、`assessment.ts`（`EvalReadSchema` 变体）、`app/http.ts`（state 视图的可选 `sourceProblem`）、`client/deployment.tsx`、`client/locales.ts`（`deploymentLocal*` 等面板词条；setup 词条已在提交 3）、`examples/profile.cordis.patch.yml`、面板两 spec、`panel-local` 与本地入口/工具/集成 spec；007 表增量 | 1 + 2 + 3 | `pnpm typecheck && pnpm vitest run tests/local-*.spec.ts tests/panel-local.spec.tsx tests/panel-source.spec.tsx tests/panel-deployment.spec.tsx tests/docs.spec.ts` |
| 5 | `feat(prompts): local prompt set and skills` | 13 个提示词与技能文件、`prompts/cli.md` 拆分（gh 用法移到 `cli-github.md`）、Feishu 技能正文去掉 PR/merged、`promptPart.skill/local` 词条、`app/context-local.ts`、`app/context.ts` 一行、`app/prompts.ts`（mode 贯穿、`defaults()`/`parts()`/`current()`）、`app/http.ts`、`app/resources.ts`、`app/skill-files.ts`、`app/sessions.ts`、`executor/dsh.ts` 文案、`tests/local-prompts.spec.ts`、`tests/local-locales.spec.ts`；007 表增量。说明：`prepareTemplate()` 的代码在提交 2（适配器）已交付，本笔只有它的验收与集成（两套模板文本断言、模板 A 的真实执行）。 | 1 + 2 + 3 | `pnpm typecheck && pnpm vitest run tests/local-prompts.spec.ts tests/local-locales.spec.ts tests/prompts.spec.ts tests/docs.spec.ts` |
| 6 | `docs(local): operations` | `docs/003`、`004`、`006`、`007` 的成文与最终表 | 1 + 3 | `pnpm typecheck && pnpm vitest run tests/docs.spec.ts`；P4 再跑全量 |

三个具体原因：

- 提交 2 只新增文件、没有生产调用点，可以先落。提交 3 的 `resolveLocal` 要用它的 `LocalGit.inspect()` 填 `LocalHub.baseSha`，所以适配器排在类型前面；反过来把类型放提交 2、适配器放提交 3，会让提交 2 的 `resolveLocal` 依赖还不存在的 `LocalGit`（R2 P1-3 的第一条就是这么被打回的）。
- 提交 4 的 `sources/local.ts` 与 `app/local.ts` 要用提交 3 的 `LocalConfig`/`LocalHub`/`Deployment` 类型，顺序保证它单独 typecheck 过。
- 007 表跟着每个新增 src/spec 的提交走：`tests/docs.spec.ts:58`、`:63` 是双向强制，把表押到提交 6 会让提交 2 到 5 的自检红（R1 P1-2 的提交级修正，R2 P1-3 的第二、三条）。

阶段对应：P0 是提交 1；P1 是提交 2 与 3（适配器 + 类型/解析/环境）；P2 是提交 4（入口、启动链、面板、示例与夹具）；P3 是提交 5（提示词）；P4 是提交 6（文档）。`examples/profile.cordis.patch.yml` 与 `src/app/tools/executor.ts` 都在提交 4（P2），与 §12 的 P2 交付一致。

### 15.2 rebase 前记录基线

动手前先存一份可比对的状态，否则 rebase 之后无法证明「没丢东西」。以下命令假定依赖已安装（`pnpm install`）；当前工作区没装 `node_modules`，实现开始后才可执行。

```sh
git branch -f backup/pre-rebase HEAD
git diff --name-only 8c32a9d...HEAD | sort > /tmp/local-files-before.txt
git log --oneline 8c32a9d..HEAD > /tmp/local-commits-before.txt
pnpm typecheck && pnpm vitest run        # 基线必须先绿
```

第二行的文件清单就是「我们的改动面」。rebase 之后拿同一命令对比，多出来的文件要么是上游改的，要么是我们丢错了。

### 15.3 命令序列

```sh
git remote add upstream <url>             # 只做一次
git fetch upstream --prune
git config rerere.enabled true            # 只做一次，冲突解决可复用

# 先看上游从分叉点以来有没有碰我们的热点
BASE=$(git merge-base HEAD upstream/main)
git diff --name-only "$BASE"..upstream/main \
  | grep -E '^(src/deployment\.ts|src/setup\.ts|src/app/(setup|runtime|http|prompts|context|resources|assessment)\.ts|src/app/tools/(main|executor)\.ts|src/infra/environment\.ts|src/executor/dsh\.ts|src/sources/github\.ts|src/client/(deployment\.tsx|locales\.ts)|docs/007-architecture\.md)$'

git rebase upstream/main
```

冲突时的循环：

```sh
git status --short
# 按 15.4 的规则改文件；不要用 git checkout --ours/--theirs 整文件覆盖
git add <file>
git rebase --continue
```

一处命令行为要记住：rebase 过程中 `--ours` 是上游新基线，`--theirs` 是被重放的我们的提交。按符号直觉用会取反。整文件取一边只在一种情况下允许：这个文件的所有改动都在我们这一侧（纯新增），且上游没改它。

放弃与找回：

```sh
git rebase --abort                        # 回到 rebase 前
git reflog show --format='%h %s' | head   # 找回 rebase 中间态
```

### 15.4 冲突热点与解决规则

| 热点 | 典型冲突形态 | 解决规则 |
| --- | --- | --- |
| `src/app/runtime.ts` | 同一区域新增字段、新增启动调用 | 两边都留；我们的调用放在上游块之后，不改上游行顺序 |
| `src/app/tools/main.ts` | 工具数组新增项、Host 接口新增字段、eval schema 分支 | 并集；工具项放数组末尾，字段放接口末尾，schema 取上游后再包 mode |
| `src/app/tools/executor.ts` | `pr_number` 描述与 `readPull` 分支 | 取上游工具定义，把两处包成条件；不改上游其他参数 |
| `src/app/prompts.ts` | `PART_KEYS` 数组、`builtInParts` 对象、`skills()` 函数体 | 并集；键按上游分组格式插入，函数体先取上游再在最前加 mode 分支 |
| `src/app/context.ts` | `sourceSkills` 对象加键 | 并集；`local` 键追加在对象末尾 |
| `src/app/resources.ts` | Resources 数组与路由表 | 并集；github 项包成条件，其他项不动 |
| `src/infra/commands.ts` | `repository` getter 改收窄 | 取上游 getter，改成 `githubDeployment(...)` 一次收窄；方法体不动 |
| `src/sources/github-pull.ts` | 三个签名改成 `GithubDeployment` | 取上游函数体，只换入参类型；调用方在 github.ts 已收窄 |
| `src/app/prompts.ts` | mode 贯穿 `builtInParts`/`promptParts`/`composePrompt`/`current()` | 先取上游版本，再逐处加 mode 参数与分支；GitHub 默认路径保留 |
| `src/app/skill-files.ts`、`src/app/sessions.ts` | 本地技能正文与注册元数据 | 并集；`load('local')` 与 bundled 判定加 `'local'` |
| `tests/fixtures/host.ts` | 本地启动路径、mock 与 kind 注册 | 按 mode 分支，GitHub 模式行为不变 |
| `src/sources/github.ts` | `environment.values` 与 `facts` 函数体开头 | 取上游函数体，在开头加 mode 判断，GitHub 路径保留原文 |
| `src/infra/environment.ts` | 同一函数体中间 | 先取上游整个函数，再把本地分支包成外层 `if`，GitHub 路径逐字保留上游 |
| `src/deployment.ts` | `Config` 对象、`Deployment` 类型、`resolveDeployment` 函数体 | 插入并集；`resolveDeployment` 取上游整段移入 `resolveGithub`，原函数只剩转调 |
| `src/app/setup.ts` | `resolve()` 与 `checkAccounts` | 取上游函数体，把 mode 分支与断言作为外层插入 |
| `src/client/locales.ts` | 两个语言对象的同一位置 | 并集；zh 与 en 必须成对加，漏一处 `tests/locales.spec.ts:35` 会红 |
| `docs/007-architecture.md` | Modules 或 Tests 表格行 | 并集；我们的行追加在表末，不插进既有序里；`tests/docs.spec.ts:58`、`:63` 会验证两边都在 |
| `tests/*.spec.ts` | 我们不改既有断言，冲突只发生在既有测试文件 | 冲突说明上游改变了行为，先读上游提交，再决定我们的新测试要不要跟着改 |

### 15.5 重放顺序

rebase 失败到需要手工逐笔重放（`git rebase --abort` 后 `git cherry-pick`）时，按提交序 1 到 6 走，每一步结束跑一次 `pnpm typecheck`：

1. 提交 1（文档）：无依赖。
2. 提交 2（适配器）：只新增文件；上游新增同名文件时先解决命名。
3. 提交 3（类型、部署解析与环境）：依赖 2 的 `LocalGit`；`deployment.ts`、`setup.ts`、`environment.ts`、`github.ts`、`github-pull.ts`、`commands.ts` 是热点；处理完先跑 `tests/deployment.spec.ts` 与 `tests/environment.spec.ts`。
4. 提交 4（入口、启动链与面板）：依赖 3 的类型；`runtime.ts`、`tools/main.ts`、`tools/executor.ts`、`assessment.ts` 与面板两文件是热点；处理完跑入口、工具与面板用例。
5. 提交 5（提示词与技能）：依赖 4 的 mode 与本地入口；处理完跑 compose 快照与禁用词测试。
6. 提交 6（文档）：最后做，因为前 5 笔的最终文件集决定 007 表格新增哪些行。

顺序不能反。第 5 笔要等第 4 笔的本地入口能跑，第 6 笔依赖前 5 笔的最终文件集。倒过来重放会出现「表格列了一个还不存在的文件」或「冷启动 compose 仍读 GitHub 默认值」。

### 15.6 rebase 后的验收命令与判据

```sh
# 1) 没有删上游文件
git diff --name-only --diff-filter=D upstream/main...HEAD      # 判据：输出为空

# 2) 改动面与基线一致，除上游改动之外没有意外文件
git diff --name-only 8c32a9d...HEAD | sort > /tmp/local-files-after.txt
diff /tmp/local-files-before.txt /tmp/local-files-after.txt     # 判据：差异只在预期内

# 3) 提交数没丢
git log --oneline upstream/main..HEAD                           # 判据：6 行，顺序同 15.1

# 4) 每笔补丁的内容还在
git range-diff upstream/main backup/pre-rebase HEAD             # 判据：没有整笔消失

# 5) 核心零改动承诺：只看我们这一侧，避免把上游改动算进来（R2 P2-1）
git log --format= --name-only upstream/main..HEAD -- src/core src/sources/kind.ts src/sources/host.ts  # 空
# 等价写法：git diff --name-only upstream/main...HEAD -- src/core src/sources/kind.ts src/sources/host.ts

# 6) 行为判据
pnpm typecheck && pnpm vitest run
```

第 4 条是唯一能发现「rebase 把某笔提交丢掉」的命令。git 在 `rebase` 输出里会写 `dropped <sha>`，但淹没在日志里，`range-diff` 更可靠。

第 2 条的「预期内」：`/tmp/local-files-before.txt` 是 rebase 前我们的改动面；rebase 后这个集合只应增加「上游自己改的文件」，不应减少或出现与本地模式无关的新文件。出现无关新文件，说明 rebase 把别人的工作混进了我们的分支。

## 16. hub base 更新后的同步流程

### 16.1 谁触发、什么时候

三种触发，都由人决定，插件不自动做：

- 上游 `main` 有新提交，人决定让后续工单以新代码为起点。
- 某个工单要合并前，人要求它基于最新 hub base 再验一遍。
- 定期（比如每周）同步一次，避免落后太多导致一次 rebase 冲突过多。

插件侧只提供状态读取：`LocalGit.inspect()` 给出 hub base 的当前 sha，面板把 base 短 sha 显示成一个 fact（§5.2）。是否同步、什么时候同步，是人的判断。

### 16.2 人把上游更新带进 hub

hub 的 `main` 是上游的镜像，不应该有本地提交。用快进拉取，不用强制：

```sh
HUB=<workspace>/project.git
git -C "$HUB" fetch <upstream-url> refs/heads/main:refs/heads/main
```

不加 `+`。如果报 `non-fast-forward`，说明 hub 的 `main` 上已有本地提交，停下来查：

```sh
git -C "$HUB" log --oneline <old-sha>..refs/heads/main    # 看多了什么
```

覆盖只在确认「hub 的 main 除了上游镜像没有别的提交」且「要丢弃的 sha 是误操作」时允许：

```sh
git -C "$HUB" update-ref refs/heads/main <new-sha>
```

不带 `+` 的 `fetch` 本身就是护栏：非快进会失败，人必须显式决定。代价是上游改写历史（force push）时同步会卡住，需要人手工 `update-ref`。这是有意的，历史改写的原因值得人看一眼。

### 16.3 工单分支 rebase 与重新验证

只对还活着的工单做。已结束、已合并、已停止的工单不碰。

```sh
cd <stateDir>/work/<name>
git fetch origin
git rebase origin/main

# 重新验证
git merge-base --is-ancestor origin/main HEAD && echo "rebased onto $(git rev-parse --short origin/main)"
git diff --stat origin/main..HEAD            # 判据：改动文件与 rebase 前一致
pnpm install --frozen-lockfile               # 仅当上游改了依赖
pnpm typecheck && pnpm vitest run
git push --force-with-lease origin HEAD:refs/heads/ticket/<name>
```

四条判据：

- `merge-base --is-ancestor` 证明真的在新基线上。只看 `git log` 容易把「已经 rebase 过」误判成「已经在基线上」。
- `git diff --stat origin/main..HEAD` 的文件集必须与 rebase 前同一命令的结果一致。基线变了以后统计会变，但「改了哪些文件」不应该变；变了说明 rebase 把工单改动弄丢或带进了别的文件。
- 测试必须在 rebase 之后跑。rebase 前绿、rebase 后不跑，是最常见的假绿。
- `--force-with-lease` 只对 hub 推。hub 是本地裸仓，但 lease 仍然有用：防止另一个工单误推到同名分支。

谁执行：工单还开着就让 worker 做（它能跑 shell），人只负责 16.2 的第一步与最后 review。给 worker 的话术放在工单线程里的追问：「hub 的 base 已更新到 `<sha>`，把工单分支 rebase 到新 base，重跑验证，报告新的 commit 与作者」。worker 做不了（冲突超出改动面、依赖装不上）就报 blocked，人接手。

### 16.4 多个工单基线不同

两个工单可能基于不同的 hub base。这不影响各自开发，但影响合并顺序：

1. 先把 hub base 推到最新。
2. 按工单结束先后，把每个工单 rebase 到最新 base 再验。
3. 只验最新基线上的分支，旧基线的绿不算数。

判据：人 push 上游之前看一次 `git -C "$HUB" merge-base --is-ancestor refs/heads/main ticket/<name>`，不成立的先 rebase。

### 16.5 回滚

- 工单 rebase 失败或结果不对：`git rebase --abort`；rebase 完成但未 push 时 `git reset --hard ORIG_HEAD`。
- hub base 更新到一半发现上游有问题：`git -C "$HUB" update-ref refs/heads/main <old-sha>` 退回，再通知相关工单重新 rebase。已 rebase 到新 base 的工单分支不用回退，等 hub 修好后重新 rebase 一次即可。

两个回滚都不碰上游。上游的提交由人自己处理。

## 17. 残余风险与已知限制

### 17.1 冲突面风险

| 情况 | 为什么仍会冲突 | 为什么接受 |
| --- | --- | --- |
| 上游在同一行改了 `Config`、`PART_KEYS`、`MainToolsHost` 这类插入点 | 插入点的含义位置固定，行位置会漂移 | 冲突内容是「两边都留」，机械可解；插入点总量被第 13 节限制在十几行 |
| 上游重命名或删除我们调用的函数（`writeEnvironment`、`verifyEnvironment`、`composeSkill`、`readPull`） | 我们在新代码里按名字调用 | 失败发生在 `pnpm typecheck`，不是运行时；改一处调用点即可 |
| 上游改了设置 schema 的必填项或迁移逻辑 | 本地模式的分支判断读旧结构 | zod 解析与测试会红，属编译期或测试期可见的失败 |
| 上游新增一个 Source kind 也叫 `local`，或新增同名文件 | 路径与 id 撞车 | 设计评审时先查 `src/sources/`；撞了就改名，不合并两套行为 |
| 上游改了 `prepareDirectory` 的行为（cwd、环境变量、超时） | 我们的 prepare 模板依赖这三件事 | C10 引用的测试会红；行为变了要重新验模板，不能只改测试 |
| 上游改了 `docs/007` 两张表的结构 | 表格行并集变成结构改动 | 结构变更显式，跟着改格式，信息不丢 |
| 上游改写历史（force push 到 main） | hub 快进拉取失败 | 有意让同步卡住，由人确认后 `update-ref` |
| 上游改提示词默认文案 | 本地文件是新增的，不冲突；但已保存的提示词 revision 不自动切换 | 运行期行为不是 rebase 冲突；部署文档写明切模式后检查三段 |
| 多个工单基于不同基线 | 不是 rebase 冲突，是合并顺序问题 | §16.4 的判据把它降级为流程问题 |

九条里只有第一条需要人工判断（读两边的改动意图），其余都能靠 typecheck、测试或显式命令暴露。这是「冲突面压到最小」的实际含义：不承诺零冲突，承诺冲突可见、可解、不静默。

### 17.2 三处明确的取舍

**选「投递即接单」而不是「先 Eval 再接单」（D2）。** 操作者是直接下命令，而 Eval 模型那条路在默认 `observe` 模式下不建单（C9），要让它工作就得把部署切成 `auto` 并启用规则，等于为本地模式改一套为主动推断设计的授权配置。代价是本地模式少一层模型判断，授权依据只有 Gate 的允许名单。

**选「hub 不配上游 remote」而不是「配好上游但提示词禁止推」（D3）。** 提示词约束挡不住一个想推的模型，而配置层面没有 remote 时 push 连目标都没有。代价是人推上游要敲完整 URL。安全边界落在代码与配置上，不落在文案上。

**选「本地模式 Eval 不读仓库」而不是「实现经 hub 读取」。** 实现经 hub 读文件需要新增一套读路径与权限边界，而本地模式默认根本不走 Eval（D2 默认接单）。代价是 `accept:false` 时评估器只能看线程上下文，看不到代码，判断质量下降。若将来本地模式常走 Eval，再补读取。

### 17.3 已知限制

以下限制不改，写明原因：

| 限制 | 原因 | 影响 |
| --- | --- | --- |
| 切回 GitHub 模式后面板留一张「未安装」的本地 Source 卡 | `settings.sources.local` 留在设置里，`instances()` 的 orphaned 分支会列出它（`src/sources/registry.ts:46` 至 `:49`）；设置层没有移除条目的分支（`src/app/settings.ts:130` 至 `:137`），关闭、清空、留空都不删条目（R2 P2-8） | 第一版无法移除，只能忽略这张灰卡；部署文档按这个说法写 |
| 切模式后已保存的提示词文本不自动切换 | `PromptConfig` 存文本；自动改写会覆盖人写过的内容 | 切模式后要人工检查三段，必要时点「恢复默认」 |
| `accept:false` 的 Eval 在本地模式读不到仓库 | 见 17.2 第三条 | 评估质量受限，属有意取舍 |
| Channel 的 `sent` 只表示「进了 relay 队列」 | relay 是 durable effect，投递成功与否由 effect 记录；Outbox 回执只看 enqueue | 面板回执可能与主会话实际看到有秒级差；测试计划没有端到端用例（评审未核清单第 3 条），接受 |
| 模板 B 共享对象库 | worktree 与缓存库共享对象；一个 worker 跑 `git gc --prune=now` 会影响其它工单 | 只作可选模板，默认模板 A；文档写明风险与 `git worktree prune` |
| 大仓每个工单完整克隆 | 模板 A 的克隆体积等于仓库体积乘工单数 | prepare 有 10 分钟超时；大仓改用模板 B 或缩小仓库 |
| 数据库只增不减 | 现状即如此，没有 TTL | 长期使用 `<stateDir>` 变大；靠备份与重建 |
| 模式开关在 profile 配置里，不能在面板点 | 放设置块会让模型有机会切掉 GitHub 检查（§7.1） | 每次切换要改配置并重启 |
| 不支持多 hub | `SourceRegistry` 按 kind id 一个实例（§14.4） | 第二个项目要另起一个 DSH profile |
| 本地 kind 不是 Cordis 插件 | 它的 Channel 需要注入 `Sessions.relay`（C7、§5.1） | 写法与 github、feishu 不统一；目录 Source 将来要提升为插件 |
| 无 PR 时工单终止态是 `completed`，不表达「待人 review」 | C25；review 是人的动作，不建模进工单 | 想知道分支是否已推上游，只能看 hub 与人自己的记录 |
| `SETUP_PROBLEMS` 词条没有仓库级自动检查 | 现有 `tests/locales.spec.ts` 只遍历 `USER_ERRORS`/`REASONS`（C16、P2-1） | 本设计新增一条测试补上；若测试被删，词条缺失不会被发现 |
| 单一 `Deployment` 接口下每个 GitHub 读取点都要显式收窄 | `strict: true` 会把漏收窄写成编译错误（§7.2），所以不会静默；代价是读取点多的时候样板代码多 | `githubDeployment()` 统一错误文案与拒绝行为；收窄写法集中在一处，便于评审 |
| 提示词 override 与 mode 无关 | 同一个 part key 按 mode 换内置文本（§9.2），面板覆盖的是键而不是模式 | 人写的覆盖在两种模式下都生效；切模式后要检查覆盖文本是否仍适用 |

实施注意（R3 的 N8 至 N12，属实现级，不改方案）：`current()` 的冷启动返回值按 §9.2 第 4 条写，不用不存在的 `currentMetadata`；`builtInParts` 的缓存按 mode 分键；`Prompts` 的 mode 参数与 `Runtime` 的 mode 参数都带默认 `'github'`，这样 `tests/prompts.spec.ts`、`tests/migration.spec.ts`、`tests/runtime.spec.ts`、`tests/model-surface.spec.ts` 与 `tests/fixtures/host.ts` 的现有构造不用改；`builtIn()` 在基线是 `src/app/prompts.ts:77`。

## 18. 改动面清单

`新` 表示新增文件，`改` 表示修改。路径相对仓库根。数量：新增 29 个文件（5 个源文件、14 个提示词与技能、9 个测试、1 个夹具），改 39 个既有文件（24 个源文件、2 个提示词与技能、1 个示例、7 个测试文件与夹具、4 份文档，加本设计文档）。

| 文件 | 类型 | 改什么 |
| --- | --- | --- |
| `docs/local-mode-design.md` | 改 | 本文件（v3；原 v2 已被替换） |
| `src/infra/local-git.ts` | 新 | hub 校验、分支名、两套 prepare 模板、review 命令、base 同步命令（§14） |
| `src/sources/local.ts` | 新 | `SOURCE`、`LocalRequest`、`localThreadKey`、`localTrigger`、`createLocalKind`（scope/policy/environment/threadContext） |
| `src/sources/local-channel.ts` | 新 | `sendLocal`（relay 到主会话）、`localLink`（标签） |
| `src/app/local.ts` | 新 | `LocalRequests`：前置检查、构造 Trigger、投递、追问判断、可选接单、`notAdmissible` 译人话 |
| `src/app/context-local.ts` | 新 | 本地提示词与本地 admission/handoff 的加载（§9.2） |
| `prompts/orchestrator-local.md` | 新 | 本地主会话角色段 |
| `prompts/worker-local.md` | 新 | 本地 worker 角色段（作者、分支、不推上游） |
| `prompts/work-local.md` | 新 | 本地工作规则 |
| `prompts/dispatch-local.md` | 新 | 本地派工规则 |
| `prompts/replies-local.md` | 新 | 本地回复规则 |
| `prompts/subscriptions-local.md` | 新 | 本地订阅规则 |
| `prompts/admission-local.md` | 新 | 本地 admission（不读仓库） |
| `prompts/handoff-local-orchestrator.md` | 新 | 本地主会话的交接规则 |
| `prompts/handoff-local-worker.md` | 新 | 本地 worker 的交接规则；与 orchestrator 那份互不出现对方工具名 |
| `prompts/team/communication-local.md` | 新 | 本地沟通段 |
| `prompts/team/scope-local.md` | 新 | 本地范围段 |
| `prompts/team/delivery-local.md` | 新 | 本地交付段（commit、作者、push hub、不推上游、不开 PR） |
| `prompts/cli-github.md` | 新 | 从 `cli.md` 拆出的 gh 用法，只拼进 `skill/github`（R2 P2-3） |
| `skills/dsh-superagent-local/SKILL.md` | 新 | 本地 hub 操作技能 |
| `src/deployment.ts` | 改 | `Config.mode`、单一 `Deployment` 接口（可选 `repository`/`github`/`local`）、`LocalHub`（含 `baseSha`）、`LocalConfigSchema`、`resolveGithub`/`resolveLocal`、`resolveDeployment` 签名保留、`SETUP_FIELDS.local` |
| `src/index.ts` | 改 | 读 `config.mode` 传给 `Runtime`（`Machine` 不加字段，C28、R2 P1-4） |
| `src/setup.ts` | 改 | `SetupPlace` 加 `'local'`；`SETUP_PROBLEMS` 加 9 个码 |
| `src/app/setup.ts` | 改 | `resolve()` 按 mode 选解析器；`checkAccounts` 按 block 分派；`SetupHost` 只加 `mode`（断言已移到注册期守卫） |
| `src/infra/environment.ts` | 改 | `writeEnvironment` 本地分支（`[user] name/email`、空 helper、失败 gh shim、中性提示语）；`verifyEnvironment` 本地分支 |
| `src/sources/github.ts` | 改 | `environment`/`facts` 按 mode 收窄，十处读取改走 `githubDeployment()`（§7.6、R2 P0-1） |
| `src/sources/github-pull.ts` | 改 | 三个函数入参改成 `GithubDeployment`（R2 P0-1） |
| `src/infra/commands.ts` | 改 | `repository` getter 与 `:76`、`:85` 的 `deployment.github.cli` 改走 `githubDeployment()`（R2 P0-1、R3 N1） |
| `src/app/runtime.ts` | 改 | mode 构造参数；本地 kind 注册；给 `SourceRegistry` 注入按 mode 的注册期守卫；`toolHost.local`；`toolHost.github` 可选；`links()` 与 `pullEndNotices` 守卫；`SetupHost.mode`；`setupProblem` 透出 |
| `src/app/tools/main.ts` | 改 | `MainToolsHost.local`；注册 `orchestrator_request`；`orchestrator_eval_read` 用 `.omit()` 收窄 |
| `src/app/tools/executor.ts` | 改 | 提交 3：缺失登录名时 `pr_number` 描述用中性文本回退（`:82`）；提交 4：`github` 上下文改可选、`readPull` 分支按 mode 跳过 |
| `src/app/assessment.ts` | 改 | `EvalReadSchema` 按 mode 出变体（R2 P2-7：admission 文本不在这里） |
| `src/app/prompts.ts` | 改 | mode 贯穿 `builtInParts`/`builtIn`/`promptParts`/`composePrompt`；`skills()`/`composeSkill()`/构造函数；`current()` 改走 `defaults()`；新增 `defaults()`/`parts()`（`parts()` 按 mode 过滤当前不注册的 skill part）；`PART_KEYS` 加 `skill/local`；`reservedSkillNames` 检测团队技能与内置名的冲突，`builtinSkill(name)` 按模式决定注册哪个内置技能 |
| `src/app/context.ts` | 改 | `sourceSkills` 加 `local` 键，类型放宽（一行） |
| `src/app/skill-files.ts` | 改 | `bundledSkills` 加 `local: load('local')`（R2 P2-6） |
| `src/app/sessions.ts` | 改 | `:320` 的 bundled 判定包含 `'local'`；查找导出为 `bundledSkillFor`；注册元数据由 `skillRegistration` 生成，`bindSkills` 复用（R2 P2-6、P3 修复笔） |
| `src/app/http.ts` | 改 | 提交 3：`setupView` 非 GitHub 模式 `accounts` 先返回 null；提交 4：`stateView` 的 mode 与本地事实，另加可选 `deploymentProblem`（setup 自身失败）与 `sourceProblem`（注册期拒绝），`problem` 保持合并行；提交 5：提示词页读宿主方法，`GET prompts` 带 `localMode` |
| `src/app/resources.ts` | 改 | `prompts` 的 Pick 加 `defaults`/`parts`；`github/…` 资源按 mode 不注册（P2b；P2a 未做） |
| `src/executor/dsh.ts` | 改 | `RESUMED`、`RETRIED` 去掉 PR 依赖 |
| `src/client/deployment.tsx` | 改 | 部署页按 mode 显示本地四行 |
| `src/client/locales.ts` | 改 | 提交 3：9 个 `setup.local*` 与 `problemSetupFix.local` 共 10 个词条（`TEXT` 字面量键类型强制）；提交 4：`deploymentLocal*`、`deploymentSourceProblem`、`problemSourceRegistration`、`problemSourceRegistrationFix` 等面板词条；提交 5：`promptPart.skill/local`、`promptReservedSkillsGithub`、`promptReservedSkillsLocal`（保留名两种模式的文案） |
| `src/sources/github-channel.ts` | 改 | 提交 3：可选字段后读 `repository`/登录名处用 `githubDeployment()` 收窄 |
| `src/sources/registry.ts` | 改 | 提交 3：构造函数加可选 guard，`register` 在 kind 生效前调用（P0-1 修复笔） |
| `prompts/cli.md` | 改 | 只留通用读法，gh 用法移到 `cli-github.md`（R2 P2-3）；本笔 +2/−4，删掉 gh 的两句、改写两句为通用说法 |
| `skills/dsh-superagent-feishu/SKILL.md` | 改 | +2/−2，把 `PR` 提法改成 issue、把 `merged forwards` 改成 forwarded bundles，让配了 Feishu 的本地安装也能过禁用词扫描（P3 的共享改动） |
| `examples/profile.cordis.patch.yml` | 改 | 增加本地模式示例（`mode: local` + 禁用 GitHub 插件那行） |
| `tests/local-source.spec.ts` | 新 | Trigger 映射、Gate、scope、policy、environment、threadContext |
| `tests/local-request.spec.ts` | 新 | `LocalRequests.submit` 五态、幂等、追问、`notAdmissible` 译人话 |
| `tests/local-deployment.spec.ts` | 新 | `resolveLocal` 边界、空 settings 面板接口、`checkAccounts` 分派、误启用注册期拒绝（真实注册顺序四种情形）、`writeEnvironment`/`verifyEnvironment` 本地分支 |
| `tests/local-git.spec.ts` | 新 | 适配器：inspect、分支名、两套模板文本、review 命令、base 同步命令 |
| `tests/local-prompts.spec.ts` | 新 | 冷启动 `current()` 的本地默认、compose 禁用词、GitHub compose 快照、技能列表与注册形态（R2 P1-1/P2-6） |
| `tests/local-tools.spec.ts` | 新 | worker 工具集无 GitHub 上下文构造、`pr_number` 被忽略、eval 读取按 mode 收窄、`github/…` 资源不可用 |
| `tests/local-locales.spec.ts` | 新 | `TEXT` 表存在全部 `setup.<code>` 与 `problemSetupFix.<place>`；model-surface 的 `topic` 禁令 |
| `tests/local-hub.spec.ts` | 新 | 真实裸仓集成：请求到分支、作者、追问、重启判重、`completed` 终止态、gh shim |
| `tests/panel-local.spec.tsx` | 新 | 注册期拒绝与部署检查失败的区分（`source-registration`）、空配置下卡片可读、中英 deployment/Setup 词条；卡片字段与 facts 的断言在 `panel-source` |
| `tests/fixtures/deployment.ts` | 改 | 增加 `testLocalDeployment` 工厂；`testDeployment` 补 `mode: 'github'`（提交 3 起类型需要） |
| `tests/fixtures/host.ts` | 改 | 提交 3：`startRuntime` 加 `mode`/`kinds`/`answers`，本地模式跳过 GitHub 模式种子；`verifyEnvironment` 的 `answers` 让 credential helper 返回空（R2 P2-5） |
| `tests/fixtures/panel-server.ts` | 改 | prompts 夹具补 `reservedSkills` 字段（空数组），供保留名警告用例 |
| `tests/fixtures/github-compose.json` | 新 | GitHub compose 的入库基线快照（按 `fa7e6aa` 渲染），替代原来的自比较 |
| `tests/tools.spec.ts` | 改 | defaults parts 期望去掉 `skill/local` 一行：GitHub 模式不再暴露本地技能 part（评审要求的行为变更） |
| `tests/panel-prompts.spec.tsx` | 改 | 团队技能与内置 `local` 同名的保留名警告：两种模式各一套文案，`GET prompts` 的 `localMode` 决定选哪套；parts 表按 mode 过滤后断言 |
| `src/client/prompts.tsx` | 改 | 提示词页按 `GET prompts` 的 `localMode` 选 `promptReservedSkillsGithub` 或 `promptReservedSkillsLocal` 渲染警告 |
| `tests/panel-source.spec.tsx` | 改 | 既有面板 spec 增加本地断言：7 个可编辑字段与 4 个 fact 字段（R2 P2-5、P2b） |
| `tests/panel-deployment.spec.tsx` | 改 | 既有面板 spec 增加本地断言（R2 P2-5） |
| `docs/003-execution.md` | 改 | 补本地模式的执行与交付、工单终止态 |
| `docs/004-prompts.md` | 改 | 补本地提示词清单、mode 贯穿的 compose 路径、切模式后的文本残留 |
| `docs/006-deployment.md` | 改 | 补本地模式安装、profile 禁用 GitHub 插件、prepare 模板 A/B、review 到 push 的步骤、切换与排查 |
| `docs/007-architecture.md` | 改 | Modules 表补 5 个新 src 文件；Tests 表补 9 个新测试；按提交增量补 |

不改的：`src/core/*`（含 `errors.ts`，本地模式的前置检查用普通 `Error` 加说明文本，不新增 `USER_ERRORS` 码）、`src/app/migration.ts`（只处理 GitHub 时代的旧配置，继续用 GitHub 默认提示词，理由见 §9.2）、`src/sources/kind.ts`、`src/sources/host.ts`、`cordis.patch.yml`、`package.json`、`tsdown.config.ts`。

评审点到、但确认不需要改的文件，列在这里避免复核时以为是漏项：

- `src/app/views/settings.ts`：`:36` 调 `kind.facts(setup.deployment)`，本地模式由 GitHub kind 自己按 mode 返回空对象（C18），视图层不动。
- `src/client/overview.tsx`：`:30` 用 `t(\`problemSetupFix.${place}\`)` 取词条，只要 `locales.ts` 补 `problemSetupFix.local`，组件不动。
- `src/core/errors.ts` 与 `tests/locales.spec.ts`：不新增 `USER_ERRORS` 码，两处都不动。
- `src/app/migration.ts`：只处理 GitHub 时代的旧配置，继续用 GitHub 默认提示词（§9.2）。

`src/core/*` 零改动的代价：工具在「本地模式还没配置好」时抛的是普通 `Error`，面板与其他工具的错误呈现方式不完全一致。换来的是领域核心与错误码表一行不动。

## 19. 评审处理对照

每条评审意见一行。复核时按「落点」节号打开原文即可，不用猜。

R2 的关闭统计：R1 的 20 条里 15 条已关、5 条部分关、0 条未关；v3 把 5 条残留（R1 的 P1-2、P1-3、P1-5、P1-7、P2-6）与 R2 的 13 条一起处理，对照从 19.5 起。

R3 窄核（`team-logs/design-verify-R3.md`）判 v3 为 FAIL 2/5：P1-1、P1-4 已关；P0-1、P1-2、P1-3 部分关。v4 只做机械修正，对应关系是：P0-1 的 `commands.ts:76`/`:85` 漏项见 §7.3、§7.6、§13.2、§18；分派位置与 `deployment.ts` 提交归属见 §7.3、§13.2、§15.1；`tests/fixtures/deployment.ts` 见 §13.2、§15.1、§18；模板 B 的三条回归见 §11.5；§19.6 的编号与顺序已按 R2 恢复。R3 的 N8 至 N12 属实现级，写进 §17.3 末尾的实施注意，不改方案。

### 19.1 R1 的 P0（4 条，全部已关）

| 编号 | 意见要点 | 处理 | 落点 |
| --- | --- | --- | --- |
| P0-1 | `hub` 必填使面板与 setup 先抛 ZodError，首启死锁 | 改：`hub` 默认空串，校验全部移入 `resolveLocal` 抛 `SetupError`；新增空 settings 下 `GET state`/`GET sources` 不抛错的用例；C21 写进现状约束 | §2 C21、§5.2、§7.3、§7.8、§11.1 |
| P0-2 | GitHub Source 在本地模式仍注册，environment/facts 读 GitHub 字段抛错 | 改：profile 显式禁用 + `SourceRegistry` 注册期守卫（`Runtime` 注入，按 registry 自己 `resolve()` 后的 `enabled` 判定，拒绝时记录 `githubSourceInLocalMode` 并透出部署页）；`github.ts` 的 `environment`/`facts` 按 mode 收窄；bundle 面不改写死在 §7.6 与 §10 | §2 C17/C18、§7.3、§7.6、§10、§11.1、§13.2、§15.1、§18 |
| P0-3 | worker 工具构造时读 GitHub 登录名，本地模式必抛 | 改：`ExecutorToolsHost.github` 改可选，`pr_number` 描述与 `readPull` 分支按 mode 中性化；文件进改动面与消费点清单；新增构造不抛的单测 | §2 C19、§7.6、§11.1、§18 |
| P0-4 | 本地提交身份未定义，第一次 commit 必失败 | 改：`LocalConfig` 加 `authorName`/`authorEmail`；`worker-gitconfig` 写 `[user] name/email`；两个环境变量供报告与提示词；集成断言作者 | §5.2、§5.8、§7.4、§7.5、§8.3、§11.1、§11.2 |

### 19.2 R1 的 P1（7 条：P1-1、P1-4、P1-6 已关；P1-2、P1-3、P1-5、P1-7 的残留见 19.6）

| 编号 | 意见要点 | 处理 | 落点 |
| --- | --- | --- | --- |
| P1-1 | P1 阶段依赖 P2 的类型与环境分支，无法独立验收 | 改：v3 把类型、部署解析与环境放进 P1（提交 2、3），入口放 P2（提交 4）；P2 不再只是兼容处理，见 19.6 的 P1-3 | §12、§15.1 |
| P1-2 | 新增 src 文件后 `docs.spec` 让 P1–P3 验收必红 | 改：每阶段交付包含「同步 007 两张表」；P1–P3 用定向测试命令，全量放 P4（R2 指出提交级仍会红，残留见 19.6 的 P1-3） | §12 每阶段、§15.1、§11 |
| P1-3 | `resolveDeployment` 改签名与「现有测试不改而绿」冲突 | 改：保留原签名作为 GitHub 入口，新增 `resolveLocal`，按 mode 分派在调用方（`Machine.mode` 的残留见 19.6 的 P1-4） | §7.3、§7.1、§10、§15.1 |
| P1-4 | 提示词常量函数化破坏 `migration.ts`/`http.ts`/`tests/prompts.spec.ts` | 改：采用增补的结论（D4），新增 `context-local.ts`，`context.ts` 只加一个键；`migration.ts` 与 `tests/prompts.spec.ts` 不动；`http.ts`/`resources.ts` 各 1 至 2 行 | §1 D4、§9.2、§9.3、§18 |
| P1-5 | 本地 compose 仍含 dispatch/communication 的 PR 指令 | 改：11 个含 GitHub/PR 的段全部给本地版本，清单与计数写在 §9.1；验收加禁用词测试（技能面的 `cli.md` 残留见 19.7 的 P2-3） | §9.1、§9.5、§11.1 |
| P1-6 | eval 的仓库与资源读取在本地断，消费者清单不全 | 改：本地模式从 `orchestrator_eval_read` 的 schema 去掉 `file`/`directory`，不注册 `github/…` 资源，用 `admission-local`；`resources.ts`/`assessment.ts`/`tools/main.ts` 进清单 | §2 C22、§5.9、§7.6、§11.1、§17.2 |
| P1-7 | 模板 B 的 `origin/$BASE` 不存在 | 改：v3 用裸克隆加显式 fetch refspec（mirror 的写法在 R2 被推翻，见 19.6 的 P1-2）；模板 B 进手工验收 | §8.2、§11.5 |

### 19.3 R1 的 P2（9 条：8 条已关；P2-6 的残留见 19.7 的 P2-8）

| 编号 | 意见要点 | 处理 | 落点 |
| --- | --- | --- | --- |
| P2-1 | 新增 setup 错误码与词条没有自动检查（C16 说法过头） | 改：C16 表述改为「只覆盖一部分」；新增测试遍历 `SETUP_PROBLEMS` 全码与 `problemSetupFix.<place>` 全 place；`problemSetupFix.local` 进词条清单 | §2 C16、§7.7、§11.1、§18 |
| P2-2 | `UserError('not_a_member')` 这个 code 不存在 | 改：写明 Gate 拒绝走 `UserError('notAdmissible')`，`not_a_member` 只是 reason code；工具自己补用户名译人话，不新增 `USER_ERRORS` 码 | §5.7、§6.5 |
| P2-3 | Thread facts 形状不符合 `ThreadFact` | 改：facts 写成 `{ conversation: { value }, base: { value } }` | §5.4 |
| P2-4 | `worktree_name` 没复用 `WorktreeNameSchema` | 改：工具参数复用该 schema | §6.1 |
| P2-5 | 模型可见文案用 `topic` 违反 model-surface 禁令 | 改：工具参数、返回字段、模型可见文本全用 `thread`；内部 meta 改叫 `threadId`；新增 model-surface 检查 | §1 D1、§5.3、§6.1、§11.1 |
| P2-6 | 切回 GitHub 后留 orphan 本地 Source 卡 | 不改：列进已知限制；「清理动作」在 R2 被指出无效，v3 改成「无法移除，只能忽略灰卡」（见 19.7 的 P2-8） | §10 第 2 条、§17.3 |
| P2-7 | `[credential] helper =` 保留与测试断言矛盾 | 改：统一为「保留 `[credential] helper =`，但不得有 `credential.https://github.com.helper`」，测试文案同步 | §7.4、§11.1 |
| P2-8 | `Setup.checkAccounts` 没按 mode 分支 | 改：按 block 分派 `resolveLocal`/`resolveDeployment`/`resolveFeishuBot`；`src/app/setup.ts` 进改动面 | §7.3、§7.6、§18 |
| P2-9 | 无 PR 的工单终止态没写明 | 改：写明无 follows 的 ready 报告结束为 `completed`，没有 review 阶段；集成加断言 | §2 C25、§8.4、§11.2 |

### 19.4 R1 的「需要人定的一件事」

评审第 206 行问 Q1（线程边界）选哪条。已由人决定：按话题分线程，模型携带 `thread`，记录在 §1 D1；v1 的 §15 待定问题已删除，不再保留待定项。

### 19.5 R2 的 P0（1 条）

| 编号 | 意见要点 | 处理 | 落点 |
| --- | --- | --- | --- |
| P0-1 | `Deployment` 联合类型的编译面与第 13 节零改动承诺、第 18 节改动面冲突 | 改：选「单一 `Deployment` 接口 + 可选 GitHub 字段 + `githubDeployment()` 收窄」；`kind.ts`/`host.ts` 的零改动保留，`github.ts` 十处、`github-pull.ts` 三处、`commands.ts` 三处进 §18；零改动判据改成只看我们这一侧；联合类型与 `Pick` 的报错定性未跑编译器，标成待实施首日验证 | §7.2、§7.3、§7.6、§13.2、§13.3、§18 |

### 19.6 R2 的 P1（4 条）

| 编号 | 意见要点 | 处理 | 落点 |
| --- | --- | --- | --- |
| P1-1 | 本地提示词的默认团队三段与新增 `-local` 段进不了 compose 路径 | 改：不新增 9 个 `*-local` 键，同一 part key 按 mode 换文本；mode 贯穿 `builtInParts`/`builtIn`/`promptParts`/`composePrompt`；`Prompts` 加 `defaults()`/`parts()`，`current()` 改为走 `defaults()`；`http.ts`/`resources.ts` 改读宿主方法；模块函数默认 `mode='github'`，`tests/prompts.spec.ts` 不改 | §9.2、§9.3、§11.1、§13.2、§15.1、§18 |
| P1-2 | v2 的 mirror 写法在 push/fetch 上不可用，替代写法与它的手工验收缺口（R3 指出 §11.5 少三条回归） | 改：v3 改用「裸克隆 + 显式 fetch refspec + `origin/$BASE` 起点」；§11.5 补四条回归验收：分支 push 回 hub、第二次 prepare 取到前进后的 base、worktree 内 `fetch` 与 `rebase` 成功（R3 N5） | §8.2、§11.5 |
| P1-3 | 六提交拆分与阶段验收互相矛盾（提交三笔依赖后一笔的类型、P1 交付散在 P3/P4、example 无归属） | 改：重排为 6 提交：提交 2 适配器、提交 3 类型与部署解析、提交 4 入口与启动链、提交 5 提示词、提交 6 文档；`tools/executor.ts` 与 `examples/profile` 进提交 4（P2）；`tests/fixtures/deployment.ts` 归提交 3；007 表按笔增量补，每笔给定向自检命令（R3 N2、N3） | §12、§15.1、§13.2、§18 |
| P1-4 | `Machine.mode` 与 `machineOf` 的四键整体断言冲突 | 改：`mode` 不进 `Machine`；由 `src/index.ts` 从插件配置读出，作为 `Runtime` 构造参数经 `SetupHost.mode` 传下去；`machineOf` 四键返回不变，`tests/deployment.spec.ts:45` 至 `:49` 不改 | §2 C28、§7.1、§10、§12、§18 |

### 19.7 R2 的 P2（8 条）

| 编号 | 意见要点 | 处理 | 落点 |
| --- | --- | --- | --- |
| P2-1 | 第 13.3 与第 15.6 的零改动判据在 rebase 后会误报 | 改：判据改成 `git log --format= --name-only upstream/main..HEAD -- <paths>`（或 `git diff upstream/main...HEAD`）；§15.2/§15.6 第 2 条的 rebase 前后对比保留 `8c32a9d...HEAD`，两处用途分开写 | §13.3、§15.2、§15.6 |
| P2-2 | 词条成对校验的引用与结论都不对 | 改：写明 `TEXT` 是单表二元组、配对由 `as const satisfies` 在类型层保证；现有测试 `tests/locales.spec.ts:9` 至 `:13` 只抓「缺 en」；`tests/local-locales.spec.ts` 只查 `TEXT` 里存在键，不分语言查两次 | §2 C29、§7.7、§11.1、§13.2 |
| P2-3 | `prompts/cli.md` 还会经 `skill/feishu` 进入本地模式技能面 | 改：`cli.md` 只留通用读法，新增 `prompts/cli-github.md` 放 gh 用法；`skill/github` 拼两者，`skill/feishu` 只拼通用段；§9.1 补 `skill/feishu` 一行；技能文本进禁用词扫描 | §9.1、§9.4、§11.1、§18 |
| P2-4 | §5.2 的 facts 承诺超出 `SourceKind.facts` 的入参 | 改：`LocalHub` 加 `baseSha`（`resolveLocal` 用 `LocalGit.inspect()` 填）；facts 只承诺配置后的四项（hub、base 与 sha、operator、upstream），配置前状态交给 Setup 问题与部署页；C31 记录接口约束 | §2 C31、§5.2、§7.2、§11.3 |
| P2-5 | 改动面漏了 `tests/fixtures/host.ts` 与两个既有 panel spec | 改：三个文件进 §18，归提交 4；§13.2 的测试行改成「新用例尽量新文件，宿主替身与面板用例按需扩展既有文件」；§11.2/§11.3 补夹具改动说明 | §11.2、§11.3、§13.2、§15.1、§18 |
| P2-6 | 本地技能只改 `context.ts` 一行注册不起来 | 改：`src/app/skill-files.ts` 加 `load('local')`、`src/app/sessions.ts:320` 的 bundled 判定加 `'local'`，两个文件进 §18 与提交 5；加「本地技能描述与 `resourceBase` 与 GitHub 技能同形」的断言；C30 记录两处来源 | §2 C30、§9.2、§9.4、§11.1、§15.1、§18 |
| P2-7 | `src/app/assessment.ts` 的改动理由与实际代码位置不符 | 改：该行改成「`EvalReadSchema` 按 mode 出变体（`assessment.ts:67` 定义、`tools/main.ts:214` 用 `.omit()` 收窄）」；admission 文本的选择归 `prompts.ts` 与 `context-local.ts` | §7.6、§13.2、§18 |
| P2-8 | 切回 GitHub 的残留清理动作写了但无效 | 改：统一为「第一版无法移除该条目，只能忽略这张灰卡」，§10 与 §17.3 同一说法；引 `src/app/settings.ts:130` 至 `:137` 说明设置层没有删除分支 | §10 第 2 条、§17.3、19.3 的 P2-6 |

### 19.8 R2 的「需要人定的一件事」

R2 没有产品层面的裁决，只要求作者在 P0-1 的两种修法里按上游 rebase 成本选一条并同步第 13 节与第 18 节。选择与理由写在 §7.2：选单一接口方案，改动文件少（联合类型方案要把 `kind.ts`、`commands.ts`、`github.ts`、`github-pull.ts` 一起改成 `GithubDeployment` 专用类型并作废 `kind.ts` 的零改动承诺），rebase 冲突点从两处扩到十处以上。
