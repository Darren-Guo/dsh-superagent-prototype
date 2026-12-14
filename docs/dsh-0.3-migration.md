# DSH 0.2.2-rc.5 → 0.3.0-rc.1 迁移设计（dsh-superagent）

- 状态：设计，未实施。按本文分批改代码，评审后再动。
- 起点：桌面应用从 DSH 0.2.2-rc.5 升级到 0.3.0-rc.1，`dsh-superagent` 声明 `engines.dsh: ^0.2.2-rc.5`，被启动版本检查拦下（`incompatible-version`）。插件是 `link:` 本地 fork，分支 `guozhongkai/local-mode`，HEAD `0d24a29`，插件版本 `0.1.0`。
- 目标：`engines.dsh: ^0.3.0-rc.1`；服务面、客户端与预设按 0.3.0-rc.1 改；三个 GitHub 模式断言文件（`tests/deployment.spec.ts`、`tests/environment.spec.ts`、`tests/prompts.spec.ts`）不改而绿；本地模式面板与后台停止在桌面端跑通。
- 不做：版本豁免、双版本兼容层、把插件改成独立进程、重写面板。

## 0. 结论摘要

1. 阻断是声明过期，不是插件用到了被删除的整块能力：绝大多数指南项落在 CUA、Forge、Desktop 通道、Office、PTC、语音、会话面板等插件未使用的面。真正要改的集中在三处：`engines.dsh` 与依赖版本、模型目录服务从 `sessionController.modelCatalog()` 移到 `modelController.catalog()`、`sessionProjections.stateOf` 回退（0.3 仍在但已 deprecated）删除。
2. 两个行为变化要显式接住：客户端 React 19（单列一批）；worker 预设的 `tool-fs` 未写 `applyPatch`，0.3 会跟随 `edit` 默认打开 `apply_patch`，本设计选择显式关闭以保持工具面稳定。
3. 数据面只有一项不可逆：DSH 会话存储格式在 0.3 写打开旧日志时发布后继文件，之后旧版不能再打开；只读打开只在内存里解码，不落盘。插件自己的 `orchestrator.sqlite` 不受影响。回滚前必须备份 `$DSH_HOME/sessions`。

## 1. 起点与目标版本事实

| 事实 | 值 | 取证 |
| --- | --- | --- |
| 桌面应用内 DSH 版本 | `0.3.0-rc.1` | app.asar 内 `dsh/package.json` 的 `version` |
| 插件声明 | `engines.dsh: ^0.2.2-rc.5`，devDependencies/peerDependencies 全为 `0.2.2-rc.5` | 仓库 `package.json` |
| 目标版本在 npm 可装 | `@deepseek-ai/dsh@0.3.0-rc.1`、`@deepseek-ai/dsh-session-store@0.3.0-rc.1` 均返回 `0.3.0-rc.1`；插件 dev/peer 列出的全部 `@deepseek-ai/dsh*` 包均可查到该版本 | `npm view <pkg>@0.3.0-rc.1 version` |
| 随宿主升级的构建依赖 | `@deepseek-ai/cordis 4.2.0`、`@deepseek-ai/schemastery 3.20.0` | app.asar 内两包的 `package.json`；npm 均可装 |
| 客户端运行时 | React 19.3（宿主模块表提供；插件构建 external 已是 `react`/`react-dom`） | app.asar 无 `react` 包，指南 `react-19-client-runtime` 说明 Web 与 Desktop 外壳提供 React 19.3；仓库 `tsdown.config.ts` 已把两者设为 `neverBundle` |
| Node | `^24.22.3 \|\| >=26.13.1` | 指南 `node-24-22-3`；桌面应用自带 24.22.3 运行时，开发与 CI 要单独满足 |
| 插件用到的 DSH 包 | 29 个 specifier；运行时值导入只来自 4 个包：`cordis` 的 `Service`、`dsh-llm` 的 `MessageId`/`ReasoningEffortId`/`freezeMessage`、`dsh-scope` 的 `scopeParentOf`、`schemastery` 的默认导出 | `grep -rn "^import .*@deepseek-ai" src`（见附录 B） |

版本选择按 `dsh-upgrade-plugin` 技能的规则：`engines.dsh` 用运行版本作下界，保留预发布后缀，即 `^0.3.0-rc.1`。它接受 `0.3.0-rc.1` 起的全部 `0.3.x`（含 `0.3.1` 这类后续补丁版），不接受 `0.4.0` 及其预发布。宿主的版本检查用 `semver.satisfies(version, range, { includePrerelease: true })`（app.asar 的 `dsh-app-boot/lib/index.js` 中 `satisfies`），所以 `0.3.1` 落在 `^0.3.0-rc.1` 内。

## 2. 插件面清单

### 2.1 服务与 API 调用点

| 面 | 插件使用 | 0.3.0-rc.1 状态 | 结论 |
| --- | --- | --- | --- |
| `ctx.agents` | `get(id)`（运行时、Sessions、Delivery、background） | 仍在，`dsh-agent/src/index.ts` 导出 `AgentRegistry` | 不改 |
| `ctx.sessionController` | `resolveAgent`、`create`、`rename`、`events`（`src/app/sessions.ts`、`src/app/resources.ts`） | `resolveAgent`/`create`/`rename`/`events` 均在（`dsh-api-session-controller/src/index.ts:203/239/259/357`）；`SessionCreateRequest` 仍有 `sessionId`/`workspaceId`/`agentPreset`（`dsh-api-session-controller/src/types.ts:211`） | 不改，类型复核 |
| `ctx.sessionController.modelCatalog()` | `resources.ts:215`、`:221`、`runtime.ts:286` | **0.3 已移除**；目录改由 `ctx.modelController.catalog()` 提供（`dsh-api-settings-controller/src/models.ts:108` 类、`:144` 方法） | 必改，见 3.1 |
| `ctx.sessionPersistence.flush()` | `role-models.ts`、`sessions.ts` | 仍在（`dsh-session-persistence/src/index.ts:210`） | 不改 |
| `ctx.systemPrompt.section()` | `sessions.ts:252`，主会话带 `complete: true` | `PromptSection` 仍接受 `name/order/interpolate/complete/retirement/replacement`（`dsh-system-prompt/src/index.ts:81-100`），`section()` 在 `:550` | 不改，验收只查一个 `complete` |
| `ctx.tools.register/restrict/guard/get` | `sessions.ts:216`、`:271-272`、`:300-301` | `register(tool)` 在 `dsh-tools/src/registry.ts:23`；`restrict`/`guard` 在 `src/index.ts:273/583`；`get(name, scope)` 在 `registry.ts:38` | 不改，类型复核 |
| `ctx.agents.get`/`agent.session` | 多处 | `agent.session.snapshotEvents()`、`requestHeader()` 仍在（`dsh-session/src/session.ts:90/189`） | 不改 |
| `ctx.get('agentPresets')` | `sessions.ts:132-137`、`:284` | `presetForSession`:115、`select`:404（`dsh-agent-preset-registry/src/index.ts`） | 不改，删除旧回退 |
| `ctx.get('sessionProjections').stateOf` | `sessions.ts:285` 的回退 | 0.3 仍导出，但标 `@deprecated`（`dsh-session-projection/src/index.ts:494`，首次调用 `:497` 告警）；本设计按新行为主动删除回退（指南 `session-state-map`） | 必改，见 3.1 |
| `subagents` 服务 | `background.ts` 的 `listDescendants`/`interrupt`/`waitForTreeWork` | 三个方法仍在 0.3（`dsh-subagent/src/index.ts`） | 不改 |
| `ctx.slots` | `main`、`sidebar.panellist`、`plugins.row.config` 三个注册点（`src/client/index.tsx:53-56`） | 三个 slot 名不在本次指南的改名清单里 | 不改 |

### 2.2 bundle 行、预设与客户端清单

- `cordis.patch.yml` 只 insert 五个行：3 个插件行与 2 个 `@deepseek-ai/dsh-agent-preset` 预设。两个预设共 32 行 `@deepseek-ai/dsh-*` 插件行，加 2 行预设声明共 34 行（同一包会在两个预设里重复）。这些包只在 `peerDependencies`/`devDependencies` 声明，不在 `dependencies`/`optionalDependencies`，按 `bundle-row-package-selection` 的规则保持旧解析，行为不变。
- 客户端清单 `dsh.client.inject` 列的是 `dsh-client-locale`、`ui-settings`、`ui-renderer`、`ui-layout`、`ui-sidebar`、`ui-workspace` 六个包根；指南只改了 `ui-slots`、`ui-primitives`、`ui-dockkit` 三个包，且保留了包根的浏览器兼容，插件没有注入这三个包，清单不动。
- 插件自己的 SQLite 是 `stateDir/orchestrator.sqlite`（`src/app/store.ts`），与会话存储无关。

## 3. 指南逐项裁决

裁决规则：先看插件是否 import 该包、注册该 slot、调用该服务或配置该键；都没有就判不适用，理由写具体取证面。适用项给改动点。

### 3.1 会改代码的七项

| 指南项 | 结论 | 理由与改动 |
| --- | --- | --- |
| `v0.2.3-alpha.1/node-24-22-3` | 适用 | `package.json` 的 `engines.node` 从 `^22.19.0 \|\| >=24.0.0` 改为 `^24.22.3 \|\| >=26.13.1`；开发容器与 CI 的 Node 同步到 24.22.3+。 |
| `v0.2.3-alpha.2/react-19-client-runtime` | 适用 | `react`/`react-dom` 从 `18.3.1` 升到 `19.3.1`，`@types/react` 升到 `~19.3`、`@types/react-dom` 到 `~19.3`；客户端代码已用 `createRoot`、`act` 从 `react` 导入、`useRef` 全部带参数，无 `ReactDOM.render`/`findDOMNode`/`defaultProps`/`propTypes`；仍要跑类型检查与面板测试。 |
| `v0.2.3-alpha.2/apply-patch-default-on` | 适用 | worker 预设的 `tool-fs` 行没有 `write`/`edit` 配置，0.3 的 `applyPatch` 跟随 `edit` 默认值（`dsh-tool-fs/lib/index.js:2226`），worker 会多出 `apply_patch`。在 `cordis.patch.yml` 的 worker 预设 `tool-fs` 行显式写 `applyPatch: false`；router 预设已 `edit: false`，同样解析为 false。代价是 worker 暂时没有 `apply_patch`；等工具面稳定后再单独开。 |
| `v0.2.3-alpha.3/models-remote` | 适用 | `resources.ts:215`、`:221` 的 `host.context.sessionController.modelCatalog()` 改为 `host.context.modelController.catalog()`；`runtime.ts:286` 的 `models: () => this.ctx.sessionController.modelCatalog` 改为 `this.ctx.modelController.catalog`；`src/http.ts:8`、`src/api.ts:2` 的 `ModelCatalog` 类型改从 `@deepseek-ai/dsh-api-settings-controller/types` 导入；`src/index.ts` 的 `inject` 增加 `modelController`，并新增 `@deepseek-ai/dsh-api-settings-controller` 的 dev/peer 声明。 |
| `v0.2.3-alpha.4/session-state-map` | 适用 | `sessions.ts:283-289` 的 `routed()` 删除 `ctx.get('sessionProjections') as { stateOf? }` 回退，改为 `agentPresets.presetForSession(agent.session) ?? agent.session.header.agentPreset`；`header.agentPreset` 仍在 `dsh-session/src/types.ts:146`。没有 agentPresets 服务时只读 header。 |
| `v0.2.3-alpha.2/sqlite-event-rows` | 适用（运维项） | 默认 profile 用 JSONL 后端（`dsh-base/cordis.patch.yml:145` 的 `root: dshHomePath('sessions')`），不触发；只有显式启用 `dsh-session-persistence-sqlite` 的 profile 才在首次打开时升级，且旧版无法再打开。迁移前按 §6 备份，不写代码。 |
| `v0.2.3-alpha.2/tool-registry-roots` | 适用（核查） | 插件没有用 `register(tool,{when})`、`setExecutor`、`ToolExecutionPipeline`，只用 `register(tool)`、`restrict({allow})`、`guard()`、`get(name,scope)`，四者在 0.3 仍在。实现时以 `pnpm typecheck` 确认 `ToolDefinition`/`ToolRunContext` 形状（`execute(args, exec)` 与 `exec.signal` 仍在 `dsh-tools/src/contracts.ts:70/279`）。不改代码。 |

### 3.2 核查后不改的五项

| 指南项 | 结论 | 理由 |
| --- | --- | --- |
| `v0.2.2-rc.5/system-prompt-integrations` | 核查后不改 | 插件只注册 section，不消费 `system/message`；主会话的 `complete: true` 仍是唯一 complete 段（每个 Session 一个 scope）。验收时看启动与一轮对话的组装没有「多个 complete」错误。 |
| `v0.2.2-rc.5/session-query-inspect-session-removed` | 核查后不改 | 全仓无 `inspectSession(`；转录读取走 `sessionController.events`（`resources.ts:128`），该方法在 0.3 仍在。 |
| `v0.2.3-alpha.3/session-store-package` | 核查后不改 | 插件对 `@deepseek-ai/dsh-session` 与 `@deepseek-ai/dsh-session/types` 的 9 处 import 全是 `import type`，没有把 `Session`/`SessionStore` 当值使用，也没有在 patch 里挂 `@deepseek-ai/dsh-session` 行；不需要加 `dsh-session-store` 依赖。 |
| `v0.2.3-alpha.3/tool-call-parent` | 不适用 | 插件没有构造 `ToolExecutionInput` 或读取 `exec.parent`；工具由 DSH 调度。 |
| `v0.2.3-alpha.4/unrecorded-session-preset` | 核查后不改 | `ensure()` 调 `sessionController.create` 时显式带 `agentPreset`（0.3 的 `SessionCreateRequest.agentPreset` 仍在）；没有 headless 一次性运行。 |

### 3.3 六个目录的完整裁决表

#### v0.2.2-rc.5（14 项）

| 项 | 结论 | 理由 |
| --- | --- | --- |
| archive-worktrees-without-sandbox-policy | 不适用 | 插件不注入 `worktrees`、不调 `ctx.worktrees`；工单目录由 `src/infra/local-git.ts` 与 prepare 模板自己管。 |
| compaction-summary-preview | 不适用 | 面板渲染自己的 JSON 视图，不用 DSH 聊天压缩标记。 |
| cua-activity-helper | 不适用 | 无 Computer Use。 |
| cua-held-inputs | 不适用 | 无 Computer Use。 |
| cua-system-input | 不适用 | 无 Computer Use。 |
| independent-action-cards | 不适用 | 工单卡片是 `src/app/cards.ts` 的自定义结构，不用 `dsh-action-cards`。 |
| list-agents-capacity | 不适用 | 插件不调 `list_agents`；只在测试替身里模拟。 |
| office-single-skill | 不适用 | worker 预设与插件都不含 office 技能/工具。 |
| personalized-recommendations-bundle-retired | 不适用 | 未安装该 bundle。 |
| pi-image-resize-defaults | 不适用 | 本地模式不读图片，插件也不配置 LLM 图片参数。 |
| ptc-default-scoped-repl | 不适用 | 无 PTC、无 `run_code`。 |
| sdk-prompt-time-zone | 不适用 | 无 SDK/profile prompt 调用。 |
| session-query-inspect-session-removed | 不适用 | 无 `inspectSession` 调用。 |
| system-prompt-integrations | 核查后不改 | 见 3.2。 |

#### v0.2.3-alpha.1（1 项）

| 项 | 结论 | 理由 |
| --- | --- | --- |
| node-24-22-3 | 适用 | 见 3.1。 |

#### v0.2.3-alpha.2（30 项）

| 项 | 结论 | 理由 |
| --- | --- | --- |
| apply-patch-default-on | 适用 | 见 3.1。 |
| bundle-row-package-selection | 不适用 | 这些包只在 `peerDependencies`/`devDependencies` 声明，不在 `dependencies`/`optionalDependencies`；按指南，未在 dependencies 声明的行保持旧解析。 |
| client-packages-dynamic-plugins | 不适用 | 插件没有注入 `ui-slots`/`ui-primitives`/`ui-dockkit`；包根类型与 `declare module` 的兼容承诺保留（`src/client/text.ts:2`、`locales.ts:791`）。 |
| conversation-focus-kinds | 不适用 | 未注册 Conversation View 或 focus kind。 |
| cordis-inspect-providers-host-runner | 不适用 | 未注册 cordis host 检查提供方。 |
| cua-macos-show | 不适用 | 无 Computer Use。 |
| cua-windows-partial-observations | 不适用 | 无 Computer Use。 |
| desktop-channel-convergence | 不适用 | 插件没有更新渠道/Desktop settings 配置。 |
| factory-content-roots | 不适用 | 未用 Component Factory。 |
| forge-local-changes-head | 不适用 | 无 Forge 面板。 |
| forge-review-lists-host-scope | 不适用 | 无 Forge 面板。 |
| forge-viewer-list-rows | 不适用 | 无 Forge 面板。 |
| general-settings-group-slots | 不适用 | 设置页经 `client-ui-settings` 的 config page 渲染，没有用 `settings.general.item`。 |
| headless-session-preset | 不适用 | 无 headless profile。 |
| hoc-slot-children-outlet | 不适用 | 三个注册点都不是 hoc 层；CSS 也不靠 `[data-slot]` 直接子选择器。 |
| invalid-tool-arguments-code | 不适用 | 没有分类 `MALFORMED_RESPONSE`/`INVALID_TOOL_ARGUMENTS` 的代码。 |
| list-item-roots | 不适用 | 未注册 list slot；`sidebar.panellist` 的样式按类名写，没有 `> button` 这类选择器。 |
| office-tools-renamed-document | 不适用 | 无 office 工具。 |
| react-19-client-runtime | 适用 | 见 3.1。 |
| responsive-standard-props | 不适用 | 没有手工构造 slot props；注册项只给 `inject: () => ({})`，其余由框架注入。 |
| sdk-cordis-inspect | 不适用 | 无 SDK profile。 |
| session-panel-indicators | 不适用 | 未注册会话面板 slot。 |
| slot-class-name-props | 不适用 | 未用 `contextMenu.button` 与 `conversation.hero.brand.mark`。 |
| sqlite-event-rows | 适用（运维） | 见 3.1。 |
| theme-standard-prop | 不适用 | 同上，没有手工 props。 |
| time-context-reminder | 不适用 | 预设里的 `dsh-time-context` 只是文案变化，插件不读它的日志文本。 |
| tool-registry-roots | 适用（核查） | 见 3.1。 |
| voice-input-cloud-default | 不适用 | 未启用语音输入。 |
| windows-cua-identities | 不适用 | 无 Computer Use。 |
| workspace-changes-timeout | 不适用 | 未配置 `workspace-changes`。 |

#### v0.2.3-alpha.3（24 项）

| 项 | 结论 | 理由 |
| --- | --- | --- |
| chat-node-presentation-hook | 不适用 | 未注册 `conversation.chat.node` renderer。 |
| cordis-emit-error-isolation | 不适用 | 插件不调 `ctx.emit`；只用 `ctx.on`/`waterfall` 监听。 |
| cordis-listener-removal-snapshot | 不适用 | 监听器生命周期由 scope 管，没有在同一次分发里 dispose 另一个监听器。 |
| cua-application-authorization | 不适用 | 无 Computer Use。 |
| cua-macos-other-spaces | 不适用 | 无 Computer Use。 |
| cua-macos-window-obscured | 不适用 | 无 Computer Use。 |
| cua-system-input-default | 不适用 | 无 Computer Use。 |
| desktop-files-remote | 不适用 | 未用 Desktop files Remote。 |
| desktop-three-channels | 不适用 | 未用 Desktop 三通道。 |
| directory-picker-composition | 不适用 | 未用目录选择器组合。 |
| environment-protocol-1 | 不适用 | 没有 `environment-ssh` 或 daemon 配置；worker 经 `dsh-subprocess` 启动本地 CLI。 |
| liveshare-plugin-offer-waits-for-bundles | 不适用 | 未装 liveshare。 |
| macos-cua-foreground-input | 不适用 | 无 Computer Use。 |
| message-feedback-live-sessions | 不适用 | 未用消息反馈。 |
| models-remote | 适用 | 见 3.1。 |
| pi-ai-model-catalog | 不适用 | 代码里没有硬编码模型 ID；模型来自设置与运行时目录。 |
| pi-ai-request-defaults | 不适用 | 角色模型显式传 provider/model/reasoningEffort，默认值变化不影响调用形状。 |
| ptc-state-loss | 不适用 | 无 PTC 提供方。 |
| session-construction-data | 不适用 | 不构造 Session 类；只通过 `ctx.agents` 与 `sessionController` 读/建。 |
| session-data-package | 不适用 | 未 import `dsh-session-data`，也没有 `ArraySessionData` 调用。 |
| session-empty-seed | 不适用 | 不直接创建 Session，空 seed 由 DSH 的 create 路径处理。 |
| session-panel-indicator-removed | 不适用 | 未注册会话面板。 |
| session-store-package | 核查后不改 | 见 3.2。 |
| tool-call-parent | 不适用 | 不构造 `ToolExecutionInput.parent`。 |

#### v0.2.3-alpha.4（22 项）

| 项 | 结论 | 理由 |
| --- | --- | --- |
| agent-creation-registry | 不适用 | 未调 `agentLoop.createAgent/resume/createFromData`；只用 `ctx.agents.get`。 |
| app-cast-frame-rate | 不适用 | 未用 app-cast。 |
| cua-macos-window-watches | 不适用 | 无 Computer Use。 |
| cua-windows-user-active | 不适用 | 无 Computer Use。 |
| declarative-agent-config | 不适用 | 未在 `@deepseek-ai/dsh-agent-loop` 行写 `agents:`；预设走 `dsh-agent-preset`。 |
| deepseek-chat-import-bundle-retired | 不适用 | 未装该 bundle。 |
| exec-host-rename | 不适用 | 未注册 `exec-host`。 |
| exec-host-ssh-bootstrap-settings | 不适用 | 未注册 `exec-host-ssh`。 |
| exec-host-ssh-node-runtime | 不适用 | 同上。 |
| forge-tool-missing-failure | 不适用 | 无 Forge 工具。 |
| forge-viewer-list-queries | 不适用 | 无 Forge 面板。 |
| pi-ai-1-9-model-catalog | 不适用 | 无硬编码模型 ID。 |
| projection-cache-cached-snapshot-options | 不适用 | 未用 projection cache。 |
| ptc-bootstrap-protocol | 不适用 | 无 PTC。 |
| session-data-service-binding | 不适用 | 未实例化 `ArraySessionData`/`ReadonlyArraySessionData`。 |
| session-panel-activities-api | 不适用 | 未注册 session panel activities。 |
| session-projection-publication | 不适用 | 未注册投影。 |
| session-projection-stopped-units | 不适用 | 同上。 |
| session-state-map | 适用 | 见 3.1。 |
| subagent-continuable-provider | 不适用 | 使用内置 `spawn` 提供方的 `tool-subagent` 行，没有自定义 provider。 |
| unrecorded-session-preset | 核查后不改 | 见 3.2。 |
| working-directory-context-plugin | 不适用 | 预设没有 `dsh-working-directory` 行；`agent-instructions` 仍在用。 |

#### v0.3.0-alpha.1（1 项）

| 项 | 结论 | 理由 |
| --- | --- | --- |
| client-ui-rewind-removed | 不适用 | 未安装、未 import、未在 patch 里引用 `dsh-client-ui-rewind`。 |

## 4. 依赖与声明变更

### 4.1 package.json

```jsonc
{
  "engines": {
    "node": "^24.22.3 || >=26.13.1",
    "dsh": "^0.3.0-rc.1"
  }
}
```

- devDependencies：24 个 `@deepseek-ai/dsh*` 从 `0.2.2-rc.5` 升到 `0.3.0-rc.1`（peer 里是 21 个，不含仅 dev 的 `dsh-client-ui-plugin-manager`、`dsh-settings`、`dsh-subagent` 三个）；`@deepseek-ai/cordis` 从 `4.1.0` 升到 `4.2.0`；`@deepseek-ai/schemastery` 从 `3.19.0` 升到 `3.20.0`；新增 `@deepseek-ai/dsh-api-settings-controller: 0.3.0-rc.1`（`ModelCatalog` 与 `modelController`）。
- peerDependencies：同一组包改 `^0.3.0-rc.1`，cordis `4.2.0`，schemastery `3.20.0`；新增 `@deepseek-ai/dsh-api-settings-controller: ^0.3.0-rc.1`。
- React：`react`/`react-dom` 从 `18.3.1` 升到 `19.3.1`（或 `^19.3.1`），`@types/react` 到 `~19.3`，`@types/react-dom` 到 `~19.3`。`tsdown.config.ts` 已把 React 设为 external，不需要改构建配置。
- `@types/node` 升到 `^24.19.5`。npm 上没有 24.22.3（24.x 最高 24.19.5），`engines.node` 的下界 24.22.3 只能靠发布版本满足；types 只影响类型面，所以按实际可装的值取，不追 `engines` 的字符串。
- 不再存在的包：`@deepseek-ai/dsh-tool-executor-native` 在 0.3 已不存在；插件没有直接 import 它，两个预设里也没有这一行，无需处理。若实现时看到旧锁文件里有它，按 `pnpm install` 结果删除。
- 锁文件：`pnpm-lock.yaml` 整体重算；不在设计阶段跑 `pnpm install`。

### 4.2 类型面变化

| 变化 | 影响 | 处理 |
| --- | --- | --- |
| `ModelCatalog` 从 `dsh-api-session-controller/types` 移到 `dsh-api-settings-controller/types` | 只有 `src/http.ts:8` 与 `src/api.ts:2` 使用 `ModelCatalog` | 改 import；`HttpHost.models()` 返回类型不变 |
| `ctx.modelController` 新服务 | `inject` 列表与三处调用 | 增加 `modelController`，替换 `sessionController.modelCatalog` |
| React 19 类型 | 客户端组件、`JSX` 全局命名空间、`useRef` 必填参数 | 客户端代码没有 `JSX.Element`；`useRef` 都已带参数；`act` 已从 `react` 导入 |
| `sessionProjections.stateOf` 仍在但标 `@deprecated` | `sessions.ts` 的 `routed()` 回退 | 主动删除回退（3.1）；0.3.x 仍可用，0.4 才可能删 |
| `ctx.modelController` 的类型增强只在根入口 | `src/index.ts` 只改 inject 时 `ctx.modelController` 是未知属性 | 在 `src/index.ts` 加 `import type {} from '@deepseek-ai/dsh-api-settings-controller'`（根入口，不是 `/types`） |
| `Session`/`SessionStore` 类值导出移到 `dsh-session-store` | 插件只用 `import type`，无值导入 | 不改；若实现时出现值导入，补 `dsh-session-store` 依赖 |

## 5. 代码改动清单

| 文件 | 改动 |
| --- | --- |
| `package.json` | engines、dev/peer 依赖、React 与类型版本；新增 `dsh-api-settings-controller` |
| `src/index.ts` | `inject` 增加 `modelController`；新增 `import type {} from '@deepseek-ai/dsh-api-settings-controller'` 加载 `declare module '@deepseek-ai/cordis'` 的类型增强 |
| `src/app/resources.ts` | 两处 `sessionController.modelCatalog()` → `modelController.catalog()` |
| `src/app/runtime.ts` | `models` 回调改读 `modelController.catalog` |
| `src/app/http.ts`、`src/app/api.ts` | `ModelCatalog` 改从 `dsh-api-settings-controller/types` 导入 |
| `src/app/sessions.ts` | 删除 `sessionProjections.stateOf` 回退，改为 `agentPresets.presetForSession(...) ?? header.agentPreset` |
| `cordis.patch.yml` | worker 预设的 `tool-fs` 行加 `applyPatch: false` |
| `tests/fixtures/host.ts` | `ctx.reflect.provide`（:269）补 `modelController`，让 `read('models')` 走新服务 |
| `tests/tools.spec.ts:49` | 旧 `Object.assign(h.controller, { modelCatalog: ... })` 桩改为 `modelController.catalog` |
| `tests/runtime.spec.ts:1532-1550` | 删掉只注入 `{ stateOf }` 的第一段，改用例名；`agentPresets` 换成提供 `presetForSession` 的桩 |
| 客户端 | 只做依赖与类型升级；不改组件逻辑（没有 React 19 移除 API 的用法） |

## 6. 数据兼容

### 6.1 插件自己的数据

`stateDir/orchestrator.sqlite` 由插件自己建表与迁移（`src/app/store.ts`），与 DSH 的会话存储无关。0.3 不改变它的路径或表结构，迁移不需要改它。

### 6.2 DSH 会话存储

- 默认 profile 用 JSONL 后端：`dsh-base/cordis.patch.yml:145` 的 `root: dshHomePath('sessions')`，即 `$DSH_HOME/sessions`。0.3 当前格式是 V4（`session-persistence-jsonl/README.zh.md` 写明「历史正文准备通过 V3→V4 补齐」「当前 V4 打开跳过发现」）。**写打开**旧日志时才发布后继文件，之后旧版 DSH 不能再打开；**只读打开**只在内存里解码迁移，不落盘。
- 只有显式启用 `dsh-session-persistence-sqlite` 的 profile 才触发 `sqlite-event-rows`：数据库在首次打开时升级为每事件一行，`frameEvents` 设置被移除，旧版同样不能再打开。
- 插件的工单记录引用 `worker-<ticketId>` 这样的 Session id；Session id 不变，升级后可继续用 `sessionController.resolveAgent` 恢复。转写读取走 `sessionController.events`，0.3 的返回仍是 `records[].event` 与 `hasMore`。
- 迁移前备份（桌面应用停止后）：
  ```sh
  cp -a "$DSH_HOME/sessions" "$DSH_HOME/sessions.bak-$(date +%Y%m%d-%H%M%S)"
  cp -a "$DSH_HOME/profiles/<profile>/package.json" "$DSH_HOME/profiles/<profile>/package.json.bak"
  cp -a "$DSH_HOME/profiles/<profile>/compatibility.json" "$DSH_HOME/profiles/<profile>/compatibility.json.bak" 2>/dev/null || true
  ```
- 插件的 `orchestrator.sqlite` 备份：停止应用后复制 `stateDir/orchestrator.sqlite`、`-wal`、`-shm` 三个文件；不要只复制主文件。

## 7. 分批提交与验收

每批都要求在 `pnpm install` 后 `pnpm typecheck` 通过。GitHub 模式的冻结面只有三个断言文件：`tests/deployment.spec.ts`、`tests/environment.spec.ts`、`tests/prompts.spec.ts`，`git diff --name-only -- tests/deployment.spec.ts tests/environment.spec.ts tests/prompts.spec.ts` 必须为空。批次 1 要动的 `tests/fixtures/host.ts`、`tests/tools.spec.ts`、`tests/runtime.spec.ts` 不在冻结面内。实现阶段不跑 `pnpm install`；这是设计阶段的约束。

### 批次 1：声明与服务面（最大的一批）

- 改：`package.json` 依赖与 engines（不含 React）、`src/index.ts`、`src/app/resources.ts`、`src/app/runtime.ts`、`src/app/http.ts`、`src/app/api.ts`、`src/app/sessions.ts` 的 `routed()`、`tests/fixtures/host.ts`、`tests/tools.spec.ts:49`、`tests/runtime.spec.ts:1532-1550`。
- 自检：`pnpm typecheck`；`pnpm vitest run tests/tools.spec.ts tests/runtime.spec.ts tests/deployment.spec.ts tests/environment.spec.ts tests/model-surface.spec.ts`。
- 全量：`pnpm test`。
- 人工：启动一次，`GET /models` 与面板的模型建议能返回目录。

### 批次 2：预设与工具面

- 改：`cordis.patch.yml` 的 worker 预设 `tool-fs` 加 `applyPatch: false`。`tests/bundle-patch.spec.ts` 不用改：它只断言 worker 的 `tool-fs` 行存在，router 行才断言 `{ write: false, edit: false }`。
- 自检：`pnpm vitest run tests/bundle-patch.spec.ts tests/tools.spec.ts`。
- 人工：worker 的工具列表没有 `apply_patch`；router 也不变。

### 批次 3：客户端 React 19（单列）

- 改：`react`/`react-dom`/`@types/*` 版本；跑 `npx types-react-codemod@latest preset-19 ./src` 后只保留必要改动；`tests/*.tsx` 的 `createRoot`/`act` 用法复核。
- 自检：`pnpm typecheck`；`pnpm vitest run tests/client.spec.tsx tests/controls.spec.tsx tests/panel-*.spec.tsx`。
- 全量：`pnpm test`；`pnpm build` 产出 `lib/client.js`。
- 人工：桌面端打开面板，控制台无 React 19 警告。

### 批次 4：文档与收尾

- 改：`docs/006-deployment.md`、`docs/007-architecture.md` 的版本与错误码描述；`examples/profile.cordis.patch.yml` 的说明。
- 自检：`pnpm vitest run tests/docs.spec.ts`；`pnpm check`（typecheck、test、build）。

每批提交信息按仓库习惯写 `feat(deps):`、`fix(client):` 这类前缀，正文写清「为什么升到 0.3.0-rc.1」与「GitHub 模式断言未改」。

## 8. 桌面端验收步骤

1. 停掉桌面应用与所有使用同一 profile 的 Host；备份 §6 的目录。
2. 在插件仓 `git checkout` 迁移分支，`pnpm install`、`pnpm build`，确认 `lib/` 与 `lib/client.js` 更新。
3. 启动桌面应用，看启动日志：不应出现 `disabling profile plugin dsh-superagent`、`skipping profile bundle "dsh-superagent"` 或 `incompatible-version`。
4. 在插件管理页确认 `dsh-superagent` 行已启用；`dsh-superagent-github` 行按模式处理（本地模式由设计禁用，GitHub 模式要启用）。如果之前被版本检查禁用，点启用并重启一次。
5. 打开管理面板：部署页显示本地四行或 GitHub 账号行；提示词页能打开、`skill/local` 与保留名提示按模式显示。
6. 跑一单：主会话发一条需求，确认工单创建、prepare 目录、worker 提交、面板状态、回复 relay 都正常。
7. 后台停止：让 worker 起一个前台命令转后台，再让工单结束，确认面板没有 stop 错误、健康项没有 `worker` 报错、主会话没有多余的 follow_up。
8. GitHub 模式回归：切回 `mode: github`，部署页显示 repository/agent/feishu，现有 GitHub 测试不改而绿。

## 9. 风险与回滚

| 风险 | 表现 | 处理 |
| --- | --- | --- |
| 版本区间写错 | 启动仍报 `incompatible-version`，但 `runtimeVersion` 已是 0.3.0-rc.1 | `engines.dsh` 必须是 `^0.3.0-rc.1`（含预发布后缀）；检查 profile 解析到的是不是这个 fork 的副本 |
| React 19 运行时错误 | 面板白屏、控制台报 `ReactDOM.render` 或 ref 警告 | 回退批次 3；按指南的移除 API 清单逐项查 |
| 模型目录服务 | `/models` 500 或类型错误 | 确认 `modelController` 已 inject、`@deepseek-ai/dsh-api-settings-controller` 已装 |
| 会话格式升级不可逆 | 回滚到 0.2.2 后旧版打不开日志 | 回滚前恢复 `$DSH_HOME/sessions` 备份；不要用 0.3 打开生产 profile 做试验 |
| SQLite 会话后端升级 | 同上 | 若 profile 显式启用 sqlite provider，先备份数据库文件；回滚时整体恢复 |
| apply_patch 工具面变化 | worker 多出工具、测试快照红 | 批次 2 已显式 `applyPatch: false`；若选择接受新工具，则同步更新提示词与工具面断言并单独评审 |
| `stateOf` 的 deprecated 告警 | 保留旧回退时 0.3.x 仍能跑，但每 Session 首次调用打一次告警 | 本设计已删回退；若实现决定保留，把告警写进已知限制，并注明 0.4 才可能删 |
| 插件行被禁用 | 启动日志显示跳过 bundle/行 | 在插件管理页重新启用；不要手改 `node_modules` 里的注册副本 |

回滚：插件是 `link:` 本地 fork，`git revert` 迁移提交并 `pnpm install`/`pnpm build` 即可回到 0.2.2-rc.5 声明；DSH 会话日志按 §6 备份恢复；`compatibility.json` 用备份覆盖。不要用版本豁免绕过检查。

## 10. 实现时还要用编译确认的点

- `ctx.tools.register` 的 `ToolDefinition` 是否仍接受 `parameters`/`output.render`（0.3 `contracts.ts` 仍是 `ToolSchema` + `execute`，实现时以 `pnpm typecheck` 为准）。
- `ctx.systemPrompt.section({ complete: true })` 在主会话只有一个；多 Session 并发启动时不会出现两个 complete。
- `sessionController.events` 的 `records[].event` 与 `hasMore` 在 0.3 的实际返回（`resources.ts:128`）。
- `ctx.modelController` 的服务名与 `inject` 写法（0.3 的 `ModelController` 构造在 `dsh-api-settings-controller/src/models.ts:108`）。
- 预设行引用的 `@deepseek-ai/dsh-tool-fs`/`dsh-tool-subagent`/`dsh-time-context` 等包名在 0.3 均存在（依赖清单与 asar 包列表已核）。

## 附录 A：指南读取命令

```sh
ls /tmp/dsh-guides/docs/upgrade-guide/
for d in v0.2.2-rc.5 v0.2.3-alpha.1 v0.2.3-alpha.2 v0.2.3-alpha.3 v0.2.3-alpha.4 v0.3.0-alpha.1; do
  for f in "/tmp/dsh-guides/docs/upgrade-guide/$d"/*/; do
    echo "== $d/$(basename "$f") =="; sed -n '1,80p' "$f/guide.zh.md"; done
  done
```

## 附录 B：取证命令与关键输出

```sh
# 桌面应用内 DSH 版本与包版本（asar 读取脚本见 team-logs/impl-review-background.md 第 0 节）
python3 /tmp/asar_ls.py | head -5        # dsh version: 0.3.0-rc.1；cordis 4.2.0
# npm 可装性
npm view @deepseek-ai/dsh@0.3.0-rc.1 version          # 0.3.0-rc.1
npm view @deepseek-ai/dsh-session-store@0.3.0-rc.1 version  # 0.3.0-rc.1
npm view @deepseek-ai/cordis@4.2.0 version             # 4.2.0
npm view @deepseek-ai/schemastery@3.20.0 version       # 3.20.0
npm view react@19.3.1 version                          # 19.3.1
# 插件 import 面
grep -rhoE "from '@deepseek-ai/[^']+'" src | sort | uniq -c
# 关键 API 在 0.3 的位置（asar 内源码路径）
#   ctx.modelController.catalog        dsh-api-settings-controller/src/models.ts:108,144
#   ctx.sessionController.events       dsh-api-session-controller/src/index.ts:357
#   ctx.tools.restrict/guard           dsh-tools/src/index.ts:273,583
#   ctx.tools.register/get             dsh-tools/src/registry.ts:23,38
#   scopeParentOf                      dsh-scope/src/index.ts:89
#   agentPresets.select/presetForSession  dsh-agent-preset-registry/src/index.ts:404,115
#   applyPatch 默认跟随 edit            dsh-tool-fs/lib/index.js:2226
#   JSONL 会话根                        dsh-base/cordis.patch.yml:145
```

## 11. 实施结果（2026-12-14）

迁移已按第 7 节四批落地，`guozhongkai/local-mode` 上的提交从 `b3b383c` 到 `4cf9b27` 五笔：依赖与服务面（`b3b383c`）、worker 预设 `applyPatch: false`（`bedcebb`）、React 19 面板（`0b63453`）、docs 的 0.3 要求（`b0f09f4`）、测试与夹具类型面（`4cf9b27`）。GitHub 模式的三个断言文件（`tests/deployment.spec.ts`、`tests/environment.spec.ts`、`tests/prompts.spec.ts`）零改动。

验证数字：`node node_modules/typescript/bin/tsc --noEmit` 无输出；`node node_modules/vitest/vitest.mjs run` 68 个文件 1301 条绿；`node node_modules/tsdown/dist/run.mjs` 11 files / 738.37 kB。批审批次 3 的独立评审判定 PASS，唯一 P2 是本文第 1 节的版本区间表述，已改。

真机验收跑在 0.3.0-rc.1 上：独立 profile `superagent-local`（3083）里，主会话收到需求后调 `orchestrator_request` 建工单，worker 在票据分支只改 README 一行，`51eea9b` 推入 hub（作者 `Local Bot <bot@local>`），人工按六项检查核对后快进上游 `main`。

实现期发现一件与本次改动无关、但会挡住验收的事实：0.3 的归档门禁（app.asar 的 `dsh-api-session-controller/src/archived-session-gate.ts`）对已归档会话的每一步直接 `reject`，`dsh-agent-loop/src/agent.ts:337` 把它记成 `turn/end { kind: 'blocked' }`，主会话因此连续空转、工单一直不建。旧主会话正是归档状态。处置办法：停服务，把 `stateDir/orchestrator.sqlite` 的 `kv` 表 `master-id` 改成新的 `orchestrator-<32 位十六进制>`，再启动，插件会建一个未归档的新主会话。第 8 节的桌面端验收里如果面板点了没反应，先按这一条排查。
