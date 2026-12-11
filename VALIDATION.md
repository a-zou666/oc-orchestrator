# 整改验证记录（2026-12-12）

本次删除旧侧边栏实现及专属测试，仅注册 composer 状态胶囊与原生设置页。没有后台设置轮询或工作区轮询；只在配置事件、会话激活事件及打开界面时按需读取。

## 宿主核查与实际限制

已检查本机安装的 CC GUI 1.2.8、随附 SDK 0.3.28 文档，以及本机 desktop-cc-gui 的 `src/features/plugins/conversation/agent-catalog.ts`。源码定义 `ctx.agent.catalog(workspacePath)` 直接返回数组：

```ts
Array<{
  engine: string; label: string; available: boolean; readOnly: boolean;
  providers: Array<{ id: string; label: string }>;
  models: Array<{ id: string; label: string; provider?: string }>;
  efforts: string[];
}>
```

本机源码构造 providers 时包含官方本地配置与用户渠道；models 保留 provider 归属。Windows Codex 的只读能力判定为 false；Pi 仅在 supportsToolConstraints=true 时为 true。以上属于本机源码和 SDK 契约核查，**不是运行中的 catalog 返回值记录**。

尝试通过 computer-use 与 unified computer-use 检查运行中的 CC GUI，均返回 `Computer Use native pipe is unavailable: failed to connect native pipe: 系统找不到指定的文件。`；运行中的宿主没有开放调试监听端口。因此尚未取得真实 entries、运行时 CSS 计算值、浅深色截图或安装后的视觉验收。没有虚构本机渠道或以模拟数据代替真实返回值。

设置页独立请求配置与 catalog，工作区为空或 catalog 失败不再阻断配置表单；渠道下方显示实际收到的 available/readOnly/providers/models 数量或读取错误。catalog 按需加载时同时打印 engine、label、available、readOnly、providers、models 六个字段，未增加定时诊断。providers=[] 的可用引擎产生 provider_id='' 默认渠道项；切换渠道选择首个可用模型。没有模型时如实提示，不生成模型或替换渠道。仅 Planner 按 readOnly 限制，Executor 按宿主实际能力启动。宿主 agent.start 没有思考强度字段，原生渠道仅允许默认强度；其他三个档位可见但禁用并说明原因。

## 样式变量证据

已逐项扫描本机 `B:/zhumian/zm/cc gui/desktop-cc-gui/src/styles/theme.css` 和构建后 `dist/assets/index-DpbF7WQo.css` 的定义。styles.css 使用的全部 15 个变量均存在：

- 背景、卡片及 hover：`--color-background-primary-default`、`--color-background-secondary-default`、`--color-background-primary-hover`
- 边框与焦点：`--color-border-button-default`、`--color-separator-border`、`--color-border-focus-ring`
- 文字与状态：`--color-text-primary`、`--color-text-secondary`、`--color-text-tertiary`、`--color-text-error-primary`、`--color-text-white`
- 强调色及开关：`--color-accent-500`、`--color-control-indicator-background`
- 阴影：`--shadow-card`、`--shadow-lg`

没有 CSS var 回退值、写死的 hex 配色、原生 fieldset/legend/progress 或 emoji。胶囊跟随宿主同行控件的 12px 字号和 18px 行高；浮层宽 300px、圆角 10px，进度条高 4px；设置为 640px 单列、三张卡片、110px 标签列。

## 自动验证

- `npm test`：192 passed，0 failed，0 skipped，exit 0。覆盖真实 PowerShell 文件操作、核心编排、配置事件、无后台读取、重复状态抑制、默认渠道、模型自动选择、设置独立加载、浮层渲染及卸载清理。
- `npm run package`：exit 0，生成 main.js 与 dist/oc-orchestrator；源码与安装目录对应文件内容一致。
- `npm run build -- --check`：exit 0，271807 bytes，自包含 ESM，无外部 import。
- 最终扫描：备份文件 0、旧侧边栏文件与注册 0、两处轮询定时器 0；全部 15 个 CSS 变量在本机宿主构建样式表有定义；git diff --check 通过。

产物目录：`dist/oc-orchestrator`。本记录取代旧侧边栏时代的验收说明。

## 改动文件

- 注册与状态同步：manifest.json，src/plugin/activate.js、runtime.js、config.js、host-agent.js。
- 界面与样式：src/ui/capsule.js、settings.js、index.js，styles.css。
- 删除：src/ui/panel.js、panel.test.js、review-panel.test.js；同时删除 activate.test.js 中旧侧边栏专属用例。
- 回归验证：src/plugin/activate.test.js、host-agent.test.js，src/ui/native.test.js、test-renderer.js。
- 清理失效说明：src/core/orchestrator-engine.js 中旧面板提示，README.md、DESIGN.md、src/plugin/INTEGRATION.md、VALIDATION.md。
- 构建产物：main.js 与 dist/oc-orchestrator 中对应 manifest、main、styles、README、DESIGN。
