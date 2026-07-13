# DiffGuard AI Test Officer

**提交标题建议：方向二【AI测试官】DiffGuard：理解 PR 意图的全链路测试 Agent**

DiffGuard 是一个面向 PR / 需求变更的全链路测试 Agent 原型。它把“理解变更 → 构建测试环境 → 生成测试矩阵 → 执行验证 → 证据采集 → 报告决策”固化成稳定 workflow，而不是一次性 prompt 或脚本集合。

当前实现采用“确定性 workflow + 可选 LLM 结构化增强”的方式：规则分析先生成可复现基线，LLM 只在变更分析、测试矩阵补充和失败归因中增强判断，并且必须通过 schema 校验；模型不可用时会回退到规则结果。

## 核心闭环

```text
InputReceived
  ↓
ContextCollected
  ↓
ProjectDetected
  ↓
DeployContractResolved
  ↓
TestMatrixGenerated
  ↓
EnvironmentReady
  ↓
ExecutionCompleted
  ↓
EvidenceBundled
  ↓
FailureAnalyzed
  ↓
ReportGenerated
```

## 仓库内容

```text
agent/                     AI 测试官 workflow 与执行器骨架
apps/demo-shop-backend/    示例后端：订单预览、优惠券、支付 mock 调用
apps/demo-shop-frontend/   示例前端：结算页优惠券体验
examples/                  示例需求文档与 PR diff
mocks/payment/             WireMock 支付服务 mock
reports/                   运行后生成的报告与证据包
playwright.config.ts       浏览器 E2E 证据采集配置
deploy/chart/              Kubernetes / Helm 部署骨架
ai-test.yaml               DiffGuard 标准接入契约
```

## 快速开始

```bash
npm install
npm run demo
```

`npm run demo` 会执行 Agent dry-run，并生成：

```text
reports/project-detection.json
reports/test-matrix.json
reports/evidence-bundle.json
reports/failure-analysis.json
reports/quality-gate.json
reports/report.md
reports/report.html
```

## LLM 配置

DiffGuard 会自动读取仓库根目录 `.env.local`。DeepSeek 使用 OpenAI-compatible Chat Completions API，最小配置：

```bash
DEEPSEEK_API_KEY=...
```

`OPENAI_API_KEY` 仍作为兼容兜底读取，但推荐使用 `DEEPSEEK_API_KEY`，避免和本机其他 OpenAI-compatible 工具的环境变量冲突。

可选覆盖：

```bash
LLM_PROVIDER=deepseek
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-v4-pro
LLM_TIMEOUT_MS=120000
LLM_ENABLED=true
```

CLI 支持三种模式：

```bash
npm run agent -- run --diff examples/pr-diff/coupon-stack.diff --contract ai-test.yaml --llm auto
npm run agent -- run --diff examples/pr-diff/coupon-stack.diff --contract ai-test.yaml --llm off
npm run agent -- run --diff examples/pr-diff/coupon-stack.diff --contract ai-test.yaml --llm required
```

- `auto`：有配置就调用 LLM，失败则回退规则结果。
- `off`：完全不调用 LLM。
- `required`：LLM 缺失、请求失败或 schema 校验失败时中断运行。

### Runtime 选择与安全边界

规划 runtime 默认优先使用本机 CodeBuddy ACP；只有 CodeBuddy 不可用且配置了 API key 时，`--runtime auto` 才回退到 OpenAI-compatible API。也可以显式关闭 runtime，只保留确定性规则规划：

```bash
# 本机 CodeBuddy（命令值是可执行文件路径或 PATH 中的名称）
CODEBUDDY_COMMAND=/path/to/codebuddy \
  npm run agent -- run --diff examples/pr-diff/coupon-stack.diff --contract auto --runtime codebuddy-acp --llm off

# auto：CodeBuddy → OpenAI-compatible API → deterministic fallback
npm run agent -- run --pr-url https://github.com/TencentBlueKing/bk-aidev/pull/1684 \
  --contract auto --runtime auto --llm auto --mode dry-run

# 完全离线的规则规划
npm run agent -- run --diff examples/pr-diff/coupon-stack.diff \
  --contract auto --runtime off --llm off --mode dry-run
```

CodeBuddy 通过官方 ACP stdio 协议连接，客户端不声明文件系统或终端代理能力；权限请求默认拒绝，模型只能返回 schema 校验后的 TestPlan。生成文件只能写入隔离 workspace 的 `.diffguard/generated`，不会自动修改业务源码、提交或推送。ACP 事件、权限决定和 runtime 元数据分别写入 `agent-events.jsonl`、`permission-audit.jsonl` 和 `run.json`。

OpenAI-compatible API 仍可通过 `LLM_PROVIDER`、`LLM_BASE_URL`、`LLM_MODEL` 与 `LLM_API_KEY`（或 `DEEPSEEK_API_KEY` / `OPENAI_API_KEY`）配置；`--runtime openai-compatible` 会要求 API runtime，`--runtime auto` 才允许回退。

## GitHub PR 场景

可以直接从 GitHub PR 或 PR 列表 URL 采集 diff 和 PR 描述：

```bash
npm run agent -- run \
  --pr-url https://github.com/TencentBlueKing/bkmonitor-datalink/pulls \
  --contract ai-test.yaml \
  --mode dry-run \
  --llm auto
```

传入 `/pulls` 列表时，DiffGuard 会取当前第一个 open PR 作为场景；传入 `/pull/<number>` 时会固定采集该 PR。公开仓库无需 token；如果遇到 GitHub rate limit，可设置 `GITHUB_TOKEN`。

PR#1684 的可复验入口：

```bash
# 默认先执行不调用 ACP/LLM、也不执行测试动作的 contract auto dry-run
npm run accept:pr1684

# 在本机 CodeBuddy 可用时追加真实 ACP + execute；缺少可执行文件时明确 SKIP
DIFFGUARD_ACCEPT_LIVE=1 CODEBUDDY_COMMAND=codebuddy npm run accept:pr1684
```

脚本的 offline-runtime 阶段仍需要只读获取 PR 元数据和 diff；它关闭模型与执行动作，不会把网络不可用或缺少运行时伪装成通过。live 阶段使用 `--browser-mock allow` 仅允许 TestPlan/契约明确的浏览器 mock，并在报告中披露未覆盖真实后端集成的缺口。需要把 live 缺失视为失败时设置 `DIFFGUARD_ACCEPT_LIVE_REQUIRED=1`。

## Gongfeng / GitLab MR 场景

DiffGuard 支持 GitLab 风格 MR URL，并会按 URL 自动采集 MR 元数据、diff、target/source branch，再在临时 clone 中做 base/head 对比：

```bash
npm run agent -- run \
  --pr-url https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505 \
  --contract ai-test.yaml \
  --mode execute \
  --llm required
```

Gongfeng 当前可用 API 入口是 GitLab v3；如果 v4 不可用，collector 会自动降级到 v3。私有项目需要只读 API token：

```bash
GONGFENG_TOKEN=...
# or
GITLAB_TOKEN=...
```

没有 token 时，DiffGuard 会把它视为 MR 数据源环境失败，不能把失败归因到目标 MR。PR/MR 正文只作为参考，测试矩阵和原生命令选择以 diff、分支和 LLM 结构化规划为主。

## 真实执行版本

先启动示例业务系统和支付 mock：

```bash
npm run dev
```

在另一个终端执行：

```bash
npx playwright install chromium
npm run demo:execute
cat reports/report.md
```

HTML 报告会同步写入 `reports/report.html`，并展示 `quality-gate.json` 中的决策依据和验证缺口，适合直接作为自动化验证产物归档或打开审阅。

通用 PR workflow 的输出目录（例如 `reports/pr-1684`）以 `run.json` 为索引，通常包含：

```text
run.json                 # 来源、base/head revision、runtime、决策和 artifact 路径
test-plan.json           # schema 校验后的原生/API/浏览器/mock 计划
agent-events.jsonl       # 有界 ACP/API 事件
permission-audit.jsonl   # 权限事件子集
generated-tests.patch    # 仅 test/fixture/mock 生成物的 patch
junit.xml                # 每个 action 的状态和证据链接
evidence-bundle.json     # 脱敏后的请求、进程、截图/trace/video 索引
quality-gate.json        # 建议合并 / 不建议合并 / 需要人工确认
report.md / report.html  # 面向审阅者的结论和缺口
```

`--ci` 将质量门禁映射为进程码：`不建议合并` 为 1，`需要人工确认` 为 2，`建议合并` 为 0；默认本地探索模式仍保持进程码 0 并打印决策。

可以单独运行浏览器 E2E：

```bash
npm run test:e2e
```

本地默认通过 `PLAYWRIGHT_CHANNEL=chrome` 使用系统 Chrome；如果你已经安装 Playwright bundled Chromium，可覆盖该环境变量。

`demo:execute` 会真实执行：

```text
M-001 API Executor：调用 /api/orders/preview，验证 VIP 优惠券叠加金额
M-002 Browser Executor：调度 Playwright，收集 screenshot / trace / video
M-003 API Executor：验证优惠后金额不能小于 0
M-004 API Executor：验证无优惠普通订单金额
M-005 Mock Verifier：查询 WireMock request journal，验证支付金额透传
M-006 Observability Probe：注入 x-ai-test-run-id / traceparent
```

## 黑客松演示主线

1. 输入 PR diff 或需求文档。
2. Agent 自动识别项目组件、运行时和测试入口。
3. Agent 读取 `ai-test.yaml`，解析部署契约。
4. Agent 识别变更风险，生成测试矩阵。
5. 使用 API、浏览器、Mock、日志和可观测数据完成验证。
6. 输出可决策报告：建议合并 / 不建议合并，以及失败证据和改造建议。

## 标准接入契约

仓库根目录的 `ai-test.yaml` 描述了 Agent 如何部署、探活、mock 外部依赖、执行种子数据和定位入口。项目语言 / 运行时默认自动识别，配置只作为覆盖兜底。

```yaml
app:
  name: demo-shop
  repoRoot: .

deploy:
  type: helm
  localFallback: docker-compose

project:
  detection:
    enabled: true
    confidenceThreshold: 0.75
    overrides: {}

entrypoints:
  web:
    baseUrl: http://localhost:5173
  api:
    baseUrl: http://localhost:3001/api

dependencies:
  payment-service:
    mode: mock
    provider: wiremock
```

## 自动识别策略

DiffGuard 不要求用户在 `ai-test.yaml` 中强制声明 `language`。Agent 会优先根据 manifest、源码扩展名、框架特征、部署文件、入口命令和 PR diff 自动推断项目组件。

示例：

```text
apps/demo-shop-backend  → api  → node / typescript / express
apps/demo-shop-frontend → web  → node / typescript / vite / react
agent                   → agent workflow → node / typescript
```

只有在 legacy 项目、polyglot monorepo 或自动识别低置信度时，才需要在 `project.detection.overrides` 中做显式覆盖。

## 运行前

运行前阶段负责把不稳定的人为判断固化为 workflow：

- 读取 PR diff / 需求文档。
- 自动识别项目组件、运行时、包管理器和测试入口。
- 解析部署契约。
- 规划外部依赖 mock。
- 分析代码影响范围。
- 生成测试矩阵。

## 运行时

运行时阶段按测试矩阵调度执行器：

- API Executor：验证接口和业务规则。
- Browser Executor：用 Playwright 驱动真实浏览器。
- Mock Verification Executor：验证外部依赖调用。
- Observability Collector：预留 OpenTelemetry trace / log 采集接口。
- Evidence Bundler：收集截图、trace、日志、接口响应和测试脚本。

## 运行后

运行后阶段产出人能直接决策的报告：

- 测试结论。
- 测试矩阵结果。
- 失败证据。
- 失败归因。
- 业务修复建议。
- 可观测性改造建议。
- 可复现命令。

## Demo 中故意埋的缺陷

示例后端的优惠券计算逻辑默认包含一个可演示缺陷：VIP 用户的优惠券和会员折扣叠加顺序实现错误。

需求期望：

```ts
finalPrice = (price - 20) * 0.95
```

错误实现：

```ts
finalPrice = price * 0.95 - 20
```

Agent 会在报告中给出“不建议合并”的结论，并把失败归因到优惠计算逻辑。

## 推荐作品标题

```text
方向二【AI测试官】DiffGuard：理解 PR 意图的全链路测试 Agent
```
