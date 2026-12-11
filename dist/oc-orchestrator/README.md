# OC Orchestrator

CC GUI 可安装插件，实现单会话 Planner / Executor 规划执行闭环。支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini 四种 HTTP 协议，以及可选的本机 Codex CLI；不依赖 Antigravity 本地客户端或 ACP。

架构、官方行为依据、模块拆分与验收门槛见 [DESIGN.md](DESIGN.md)。复刻目标是公开行为机制；Google 私有提示词和内部剪枝算法未公开，不宣称拥有其原始实现。

## 安装与配置

1. CC GUI → 插件 → 从本地目录安装 → 选择包含 `manifest.json` 与 `main.js` 的目录。
2. 点击对话底部、分支选择器旁的 **OC 胶囊**，展开浮层后点击 **齿轮按钮** 直达 CC GUI 原生设置页。分别选择 Planner 与 Executor 的渠道、模型和思考强度；只有主动选择自定义连接时才显示协议、Base URL、API Key、自定义 Header。
3. 点击 **保存设置** 后，胶囊浮层会显示当前生效的渠道、模型和推理档位。
4. 设置保存到当前 Windows 用户的 `%USERPROFILE%\.oc-orchestrator\settings.json`，CLI 与 GUI 读取同一份文件。该文件含 API Key 明文；本工具不提供凭据库加密，请仅使用受信任的 Windows 用户账户。留空 API Key 保存时保留已存密钥。
5. GUI 只提供底部胶囊与原生设置两个入口。通过下方 CLI 命令提交任务，Review / Auto 的计划审批和工具审批由对应调用方处理。

`config.json` 是无密钥安装模板，不会把填写的凭证编译进 `main.js`。GUI 与 CLI 使用用户目录下的同一 `settings.json`；CLI 可设置 `OC_SETTINGS_PATH` 覆盖位置。

## CLI

`npm run cli -- --status` 只读取共享设置并显示双方模型/推理档位、上下文长度和累计 Token；不会调用模型。`npm run cli -- --prompt "任务"` 执行任务；HTTP Provider 通过 OC 分发的写文件和命令会逐项询问批准，`--yes` 明确批准这些 OC 操作。`codex_cli` Executor 的原生工具由 Codex CLI 在 workspace-write 沙箱中执行，按 CLI Provider 当前 `approval_policy=never` 不会逐工具询问；请在隔离工作区使用。交互模式下直接运行 `npm run cli`。Planner / Executor 的 Codex CLI 使用本机 Codex Provider 和凭据。

CLI 同步显示三类上下文占比、压缩次数和最近一次节省 Token；交互模式输入 `/compact` 请求压缩。宿主 `host_agent` 渠道需要 CC GUI 的 `ctx.agent`，独立 CLI 可以显示其设置，执行时明确报错，不会自动替换为本机 CLI 或 HTTP。

## 胶囊、宿主渠道与自动压缩

要求 CC GUI 提供 `registerComposerStatusItem`、`registerSettingsSection`、`openSettings` 和 `ctx.agent.catalog/start`；缺少能力时插件明确报错，禁止替代槽位或读取其他配置兜底。已核对本机 CC GUI 1.2.8 随附 SDK 0.3.28 文档，胶囊槽位位于 composer 状态行的分支选择器之后。

宿主渠道列表来自 `ctx.agent.catalog(workspacePath)`。当前 `agent.start` 没有推理档位参数，宿主渠道只能使用宿主默认思考设置；插件不会把所选档位假装传给宿主。Planner 仅允许声明 `readOnly=true` 的引擎；Executor 不受该限制，启动时按引擎实际能力传递 readOnly。没有独立 providers 的可用引擎显示“默认配置”，provider_id 为空。切换渠道自动选中首个可用模型，无需填写自定义连接参数。Executor 引擎不支持只读时，其原生工具受宿主权限控制，OC 的结构化工具请求仍经过 OC 审批。

配置只在启动、plugin-config://changed 事件、打开设置或展开胶囊时读取；工作区只在挂载和 session://activated 事件时读取，不使用后台轮询。浮层包含阶段、模型、Shared / Planner / Executor 进度、压缩次数、立即压缩、计划进度、Auto / Review 和累计 Token。自动压缩默认开启，达到配置上下文窗口的 75% 触发（允许 40%～95%）；保留原始目标、最新计划及步骤状态、最新验证和 Diff 摘要、最近两条未解决错误及最近 N 轮原文，较早历史折叠成结构化检查点。正在运行的模型请求或工具批次在安全边界处理压缩请求，避免破坏工具调用配对。保留内容本身超过阈值时不会为了压低指标删除不变量。

覆盖安装验收：从 `dist/oc-orchestrator` 重新安装同一 ID；确认对话底部 OC 胶囊可开合；点击齿轮进入原生设置，保存后检查浮层与 `npm run cli -- --status` 模型一致；点击立即压缩检查三路计数和长度变化；分别切换浅色与深色主题检查输入框、文字和进度条。卸载通过 CC GUI 插件页完成。

## 自定义 API

两个角色可使用完全不同的协议、URL、API Key、模型名和推理参数。`openai` 使用 `/chat/completions`，`openai_responses` 使用 `/responses`，`anthropic` 使用 `/v1/messages`，`gemini` 使用原生 generateContent 接口；如果已经提供完整端点，适配器会避免重复拼接。HTTPS 为默认要求，仅回环地址可使用 HTTP。

CC GUI 对网络域名进行精确授权，不支持通配。当前 manifest 仅授权 `api.xingchiapi.com`；新网关先在源码目录执行：

```powershell
npm run authorize-host -- https://your-planner-api.example/v1 https://your-executor-api.example/v1
```

再运行 `npm run package`，然后从 `dist/oc-orchestrator` 重新安装插件，授予新增主机权限。此命令只更新源码目录 manifest；不会发起 API 请求或修改已安装宿主的数据。

OpenAI 推理参数示例：`{"reasoning_effort":"high","max_completion_tokens":8192}`。Anthropic 示例：`{"max_tokens":8192,"thinking":{"type":"enabled","budget_tokens":2048}}`。参数必须与目标模型兼容，不能覆盖消息、工具列表或模型身份。

## 状态与执行边界

- **PLANNING**：物理剔除写入与命令工具，仅 `read_file`、`grep`、`list_dir`。纯问答在此直接结束；开发任务产生结构化计划。
- **EXECUTING**：按计划调用读写、终端、步骤进度与 diff 工具；完成后交 Planner 审查。
- **ESCALATED**：同一验证命令连续失败两次或出现计划外异常时冻结执行，将紧凑错误/进度/diff 摘要交 Planner 修补。
- **REVIEW / PAUSED**：等待计划确认，或达到回退/步骤工具预算后暂停，显示具体原因供用户介入。默认 `max_escalations: 3`、`max_tools_per_step: 40`，`max_tool_rounds: 24` 限制单次请求的模型轮数。
- **插话与剪枝**：新消息作废旧轮代次及待审批项，阻止旧结果继续分发工具。重复试错输出仅留在局部上下文，交接使用最新计划、验证与差异摘要。

`codex_cli` 使用本机 CLI 自身的 Provider 和凭证配置；插件 HTTP Base URL、API Key 与 headers 不会自动配置 CLI。分别设置 `planner_codex_bin` / `executor_codex_bin` 和可选的 `codex_cwd`，推理参数使用 `{"effort":"low"}`。Planner 使用 read-only，Executor 使用 workspace-write；CLI 内部工具由 CLI 管理，面板逐项审批只覆盖 OC 分发的工具。基准脚本另建独立 CLI 配置并通过环境变量提供凭证。

面板显示活跃模型、计划勾选进度、验收结果、交接摘要、diff，以及两个角色分别累计的输入/输出/总 Token。未提供用量的服务无法凭空计费；这里只显示接口报告的用量。HTTP bridge 返回整次响应，状态与工具进度实时更新，当前实现不提供模型逐 token 展示。

Provider 对 HTTP 429/502/503/504、网络异常和超时最多尝试 4 次，使用指数退避；桥接响应提供 `Retry-After` 时优先遵循。当前 CC GUI SDK 的 HTTP 桥只承诺返回 status/body，宿主未暴露的响应头无法读取。超时保护会终止本次逻辑等待，不能保证取消宿主已经发出的网络请求。无效工具参数以保留原 call ID 的原生错误结果回传当前模型，有界修复后才交给执行层；修复消耗计入 Token 用量。

Git diff 包含 staged、unstaged 和 untracked 新文件的有界预览；超限或二进制文件有显式标记。非 Git 工作区返回明确的降级结果，不把它冒充为完整 Git 审查。

文件工具限定在 Windows 本地工作区并拒绝链接逃逸。已获批的 Shell 命令以宿主用户权限执行；工作目录限制不等同操作系统沙箱。中断可阻止后续工具分发，已经交给宿主执行的命令可能要等 bridge 返回；插件不会声称已撤销其副作用。

## 开发与验证

```powershell
npm ci
npm test
npm run build
```

源码按 `src/providers`、`src/core`、`src/tools`、`src/artifacts`、`src/ui`、`src/plugin` 分离。构建生成无外部 import 的单文件 `main.js`。测试使用模拟 HTTP 和宿主 bridge；Windows 文件/终端集成测试实际启动 PowerShell，模型调用不使用真实密钥。

重新安装同一目录会热重载；卸载在宿主插件页完成。修改源码后须先重新构建 `main.js`。

真实在线验收使用 `node scripts/real-e2e.mjs`。运行前设置 `OC_CODEX_BIN` 为已核验的 `codex.exe` 绝对路径，并提供匹配的 `OPENAI_BASE_URL` 与 `OPENAI_API_KEY`。脚本锁定 `gpt-6.1-sol`、Auto、low 推理和 8 轮预算，直接以 argv 数组和 `shell:false` 启动 CLI。它在系统临时目录 `bench_oc` 验证纯问答和 Python Scheduler，自动批准该基准任务的工具操作，拒绝覆盖已有实现文件；报告、分角色用量、缓存占比和独立 Python 验证结果写入 `e2e-report.json`。缓存输入是输入 Token 的子集，不再计入总量。CLI 配置独立于日常 Codex 配置，密钥通过环境变量传入。
