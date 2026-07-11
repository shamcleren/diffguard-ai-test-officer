# DiffGuard AI 测试官 ACP 全链路设计

## 1. 目标

DiffGuard 的首个可验收产品形态是面向 Pull Request / Merge Request 的无头 CLI/CI 测试 Agent。它接收 PR/MR URL，理解变更意图和风险，在隔离工作区中生成临时测试并执行后端逻辑、HTTP/API、Mock/契约和前端体验验证，收集原始证据，最后给出“建议合并 / 不建议合并 / 需要人工确认”的质量门禁结论。

智能运行时默认通过标准 ACP 调用本机 CodeBuddy；同时保留 OpenAI-compatible LLM API。模型负责语义理解、测试规划、临时测试内容生成和失败诊断，不能直接决定测试是否通过，也不能直接修改业务源码、提交或推送。

首个真实验收对象是 [TencentBlueKing/bk-aidev#1684](https://github.com/TencentBlueKing/bk-aidev/pull/1684)。该 PR 将知识库检索方式改为 `dense` / `bm25` 多选召回通道，适合验证 DiffGuard 能否从前端变更中推导交互、请求载荷、兼容字段、条件渲染和结果摘要等跨层风险。

## 2. 当前状态与核心差距

当前仓库已经具备：

- PR/MR diff 和元数据采集；
- base/head 原生测试对比；
- 规则基线与 OpenAI-compatible 结构化增强；
- API、Playwright、Mock 和原生命令执行器；
- Evidence Bundle、失败归因、HTML 报告和质量门禁；
- Demo Shop 的完整演示链路。

当前实现仍不能作为通用 AI 测试官，原因是：

- API、浏览器和 Mock 执行仍按 `M-001` 到 `M-006` 固定 ID 分派；
- 请求体、断言、页面脚本和修复建议硬编码为 Demo Shop 业务；
- 环境准备器在 execute 模式只打印提示，没有真正管理工作区和服务生命周期；
- `CODEAGENT_COMMAND` 只是“stdin 输入 JSON、stdout 输出 JSON”的私有约定，没有 CodeBuddy ACP 会话、流式事件、取消、能力协商或权限处理；
- 项目检测只看 diff 中少量 manifest/path 信号，没有在 checkout 后扫描真实仓库；
- LLM 产生的通用 API/browser 测试矩阵通常没有匹配的真实执行器，最终会被跳过。

## 3. 已选方案

采用“ACP AgentRuntime + 受控 TestPlan + 隔离执行器”的架构。

未选择的路线：

- `codebuddy -p` 直接包装：仅作为健康检查或兼容 fallback，不作为主协议；
- CodeBuddy Agent SDK：可在未来作为供应商增强适配，但 Preview SDK 不进入首版核心；
- 让 CodeBuddy 直接修改代码和运行任意命令：不满足可审计、可复现和最小权限要求。

参考项目 `ianvs-acp` 只用于借鉴“领域接口隔离 ACP 传输、会话、权限和流式事件”的分层思想。其根仓库没有许可证，因此不复制任何源代码。ACP 客户端基于官方 Apache-2.0 的 [`@agentclientprotocol/sdk`](https://github.com/agentclientprotocol/typescript-sdk) 独立实现。CodeBuddy 作为用户本机外部进程，通过官方支持的 `codebuddy --acp` 启动方式调用。

## 4. 总体架构

```text
PR/MR URL
  ↓
Source Collector
  ↓
Workspace Manager ── clone / base / head / cleanup
  ↓
Repository Scanner ── manifests / routes / tests / build commands / changed source
  ↓
Change Analyzer
  ↓
AgentRuntime
  ├─ CodeBuddy ACP Runtime（默认）
  └─ OpenAI-compatible Runtime（替代）
  ↓
TestPlan Schema
  ↓
Plan Validator + Permission Policy
  ↓
Artifact Materializer ── 只写隔离区内的临时测试目录
  ↓
Runner Registry
  ├─ Native Command Runner
  ├─ HTTP/API Runner
  ├─ Playwright Runner
  └─ Mock/Contract Runner
  ↓
Evidence Store + Base/Head Comparator
  ↓
Failure Analyzer + Quality Gate
  ↓
run.json / JUnit XML / report.html / 原始附件
```

核心原则：

1. 模型输出计划，执行器输出事实。
2. 原始证据优先于 AI 解释。
3. 所有动作必须能被 schema 校验、权限策略约束并写入审计。
4. 环境问题、基线问题和当前 PR 缺陷必须分开。
5. 没有可靠证据时只能“需要人工确认”，不能乐观放行。

## 5. 组件设计

### 5.1 Workspace Manager

在分析前准备一次可复用工作区，替代当前每个原生测试项自行 clone 的方式。

输出 `WorkspaceHandle`：

```ts
interface WorkspaceHandle {
  rootDir: string;
  baseDir?: string;
  headDir: string;
  source: 'github-pr' | 'gitlab-mr' | 'local';
  baseRevision?: string;
  headRevision?: string;
  cleanup(): Promise<void>;
}
```

远程 PR/MR 使用临时 clone，并分别 checkout base/head。生成测试写入每个工作区的 `.diffguard/generated/<runId>/`，不修改业务文件。无论成功、失败、取消或超时，都必须在 `finally` 中停止子进程并清理临时资源。

### 5.2 Repository Scanner

在 head checkout 上扫描：

- package manager、workspace、语言和框架；
- lint、typecheck、build、unit、integration、e2e 命令；
- Playwright/Vitest/Jest/pytest/go test 等现有配置；
- 受影响组件、前后端路由和 HTTP helper；
- 与 changed paths 相邻的已有测试；
- 启动命令、健康检查和可用部署契约。

Scanner 输出结构化摘要，不把整个仓库无界发送给 API 模型。CodeBuddy ACP 会话以 `headDir` 作为 cwd，可在只读权限下进一步检查相关文件。

任意外部 PR 不再默认套用仓库根目录的 Demo Shop `ai-test.yaml`。CLI 支持 `--contract auto`：Scanner 先生成临时探测契约，用户显式提供的 contract 只覆盖相应字段。若启动命令、入口或依赖无法可靠推断，相关运行时测试必须形成验证缺口，不能使用 Demo 地址兜底。

### 5.3 AgentRuntime

上层只依赖领域接口：

```ts
interface AgentRuntime {
  readonly kind: 'codebuddy-acp' | 'openai-compatible' | 'disabled';
  connect(): Promise<AgentCapabilities>;
  startSession(input: AgentSessionInput): Promise<AgentSessionHandle>;
  generateStructured<T>(input: StructuredTurnInput<T>): Promise<StructuredTurnResult<T>>;
  cancel(reason: string): Promise<void>;
  dispose(): Promise<void>;
}
```

统一事件至少包含：

```ts
type AgentEvent =
  | { type: 'message'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool-call'; id: string; title: string; status: string }
  | { type: 'permission'; id: string; action: string; outcome: string }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number }
  | { type: 'warning' | 'error'; message: string };
```

#### CodeBuddy ACP Runtime

首版只支持 stdio：

```text
command: /opt/homebrew/bin/codebuddy（可配置和自动发现）
args: ["--acp"]
cwd: WorkspaceHandle.headDir
```

最小协议面：

- `initialize` 与协议版本/能力协商；
- `session/new`；
- `session/prompt` 与并发 `session/update`；
- `session/cancel`；
- `session/request_permission`；
- 子进程 stderr、异常退出、超时和 dispose。

客户端不声明 fs/terminal 代理能力，避免承担任意文件系统/终端实现。权限策略默认允许只读仓库检查，拒绝写文件、执行命令、网络变更、提交和推送。CodeBuddy 只需返回结构化 TestPlan；真正写入与执行由 DiffGuard 完成。

#### OpenAI-compatible Runtime

复用现有客户端并迁移到 `AgentRuntime` 领域接口。它接收 Repository Scanner 提供的有界上下文，不具备隐式文件或终端能力。`auto` 模式按配置使用可用 runtime；`required` 模式在没有成功智能规划时中断质量门禁；`off` 模式只运行确定性规则计划。

### 5.4 TestPlan Schema

计划不能再依赖固定 ID。每个测试项描述可执行策略：

```ts
interface TestPlanItem {
  id: string;
  title: string;
  source: 'diff' | 'requirement' | 'regression' | 'observability';
  risk: 'low' | 'medium' | 'high';
  layer: 'native' | 'http' | 'browser' | 'mock';
  comparison: 'head-only' | 'base-head';
  action: NativeAction | HttpAction | BrowserAction | MockAction;
  oracle: OracleSpec;
  evidence: EvidenceRequirement[];
  timeoutMs: number;
}
```

临时文件使用：

```ts
interface GeneratedArtifact {
  relativePath: string;
  content: string;
  purpose: 'test' | 'fixture' | 'mock';
}
```

约束：

- `relativePath` 必须位于 `.diffguard/generated/<runId>/`；
- 禁止绝对路径和 `..`；
- 命令以 `{ bin, args, cwd, envKeys }` 数组形式表达，禁止模型提供 shell 字符串；
- 可执行程序必须匹配项目检测结果和 allowlist；
- env 只能引用批准的键，模型不能生成或读取密钥值；
- Oracle 必须是确定性断言，不能是“让模型判断页面看起来正确”。

### 5.5 Runner Registry

`RunnerRegistry` 按 `action.kind` 分派，不按业务 ID 分派。

- Native Runner：执行已有或生成的 lint、typecheck、build、unit/integration 命令；
- HTTP Runner：按 method/url/headers/body 调用接口并执行状态码、JSON path、schema 和关系断言；
- Browser Runner：运行受控 Playwright Test 文件，支持 `page.route` API mock、截图、trace、video、console 和 network 证据；
- Mock Runner：检查预期下游请求、载荷和调用次数。

新功能验收通常使用 `head-only`；回归和原生命令优先使用 `base-head`，以区分 PR 新增失败与既有基线失败。生成测试内容应在 base/head 中保持一致。

### 5.6 Evidence、归因和报告

`run.json` 是机器可读主索引，引用而不是内嵌大附件：

- 输入与 revision；
- runtime、模型、ACP 能力和会话审计；
- TestPlan 原文及校验结果；
- 每个 action 的命令、退出码、持续时间和重试；
- base/head 结果；
- JUnit、HTTP、截图、trace、video、console、network 和生成文件 diff；
- 失败分类、置信度、验证缺口和门禁结论。

同时生成：

- `junit.xml`：CI 互操作；
- `report.html`：人工审阅；
- Playwright HTML/trace 等原始附件。

质量门禁规则：

- 当前 PR 可归因的高风险产品失败：`不建议合并`；
- 高风险项未执行、只获得弱证据、runtime required 失败、环境无法建立且无允许的 mock 降级：`需要人工确认`；
- 基线已失败而 head 未恶化：不归因给 PR，但保留 warning；
- 所有高风险关注点均有通过的专项证据，且无阻断缺口：`建议合并`。

## 6. 数据流

1. CLI 校验 PR/MR URL、contract、runtime 模式和输出目录。
2. Collector 获取 PR 元数据、diff、base/head revision 和需求描述。
3. Workspace Manager 一次性准备 base/head。
4. Scanner 从 head 仓库发现项目、命令、路由、测试和运行入口。
5. 规则分析生成可复现风险基线。
6. AgentRuntime 在 head cwd 中补充语义分析和结构化 TestPlan。
7. Plan Validator 合并规则计划与智能计划，去重并拒绝越权动作。
8. Artifact Materializer 把临时测试写入隔离生成目录。
9. Runner 按计划执行 head-only 或 base-head 验证；Browser Runner 在缺少真实环境时按契约启用 API mock。
10. Evidence Store 归档原始产物，Comparator 做归因。
11. Failure Analyzer 只基于事实证据生成解释和建议。
12. Quality Gate 生成 JSON/JUnit/HTML 并返回非零 CI exit code（当结论为不建议合并或配置要求阻断人工确认时）。
13. `finally` 清理 Agent 进程、被测服务、浏览器和临时工作区。

## 7. 权限与安全

默认策略：

- 目标业务源码只读；
- 仅允许写 `.diffguard/generated/<runId>/` 和报告目录；
- 不提交、不推送、不回写 PR；
- 不默认使用 CodeBuddy `-y` 或 bypass permission；
- 命令使用 `spawn(bin, args, { shell: false })`；
- 仅允许项目检测到的包管理器、测试器、编译器和显式 contract 命令；
- 网络默认限制为源码获取、依赖源和 contract 声明的被测地址；
- 报告对 token、Cookie、Authorization、Set-Cookie、常见 API key 字段和用户配置正则做脱敏；
- trace、video 和 network 证据包含保留期提示；
- 所有权限请求和拒绝都进入审计。

## 8. 异常与降级

- CodeBuddy 不存在或 ACP 握手失败：`auto` 尝试已配置的 LLM API，再回退规则计划；`required` 产生阻断缺口；
- ACP 返回非法 JSON：做一次带 schema 错误的修复 turn；仍失败则按 runtime mode 处理；
- 权限请求越界：拒绝并记录；如果规划因此不完整，标记验证缺口；
- clone/checkout 失败：environment，不能归因给 PR；
- 依赖安装失败：记录命令、源和 stderr；允许使用已有 lockfile/cache 重试一次；
- 真实后端或登录不可用：只有 contract 明确允许时才使用 Playwright API mock，并在报告中标注“未覆盖真实后端集成”；
- selector 失败：允许 Agent 提出替代 locator，但不能自动放宽业务断言；
- 视觉差异：不能自动更新 snapshot 基线；
- 用户取消或超时：先 cancel ACP turn，再终止子进程树和服务，最后清理工作区；
- 报告生成失败：保留 `run.json` 和原始证据，返回非零退出码。

## 9. `bk-aidev#1684` 验收设计

### 9.1 必须由 Agent 推导的风险

- `recall_channels` 至少包含一个通道；
- 最后一个已选通道不可取消；
- dense-only、bm25-only、dense+bm25 三种状态均可达到；
- 请求透传 `recall_channels`，并按当前兼容策略派生 `query_function`：dense-only 和 bm25-only 为 `semantic`，dense+bm25 为 `mixed`；后端以 `recall_channels` 决定 bm25-only 的真实召回；
- 只有多通道时展示 RRF 权重；
- RRF 文案和权重总和正确；
- 检索结果摘要展示所选通道；
- 原有知识库搜索设置没有明显回归；
- PR 声称的 lint/typecheck/build 可实际执行；
- 当前 GitHub checks 的失败不能在没有证据时直接归因给 PR。

### 9.2 预期测试计划

1. 在隔离 head worktree 执行知识库前端相关 lint、类型检查、已有测试和 build。
2. 生成 Playwright Test 与 API mock，启动前端最小可运行入口。
3. 验证默认 dense、最后一项不可取消。
4. 验证 dense-only、bm25-only、mixed 的 UI 状态和请求载荷。
5. 验证 RRF 只在 mixed 显示，vector/fulltext 权重互补且文案正确。
6. 验证结果摘要与所选通道一致，并采集截图、trace、console 和请求记录。
7. 若前端无法独立启动，至少执行组件级测试并把浏览器体验标记为阻断缺口，不能假装通过。

### 9.3 验收产物

```text
reports/pr-1684/
  run.json
  test-plan.json
  agent-events.jsonl
  permission-audit.jsonl
  junit.xml
  report.html
  generated-tests.patch
  playwright-report/
  test-results/
```

### 9.4 验收命令

```bash
npm test
npm run build
npm run agent -- run \
  --pr-url https://github.com/TencentBlueKing/bk-aidev/pull/1684 \
  --contract auto \
  --mode execute \
  --runtime codebuddy-acp \
  --browser-mock allow \
  --out reports/pr-1684
```

若没有真实后端/登录环境，命令允许使用 contract 中显式启用的 browser mock fallback。验收时必须证明：

- 本机 CodeBuddy ACP 成功完成 initialize、session 和结构化规划，或明确报告 runtime 阻断；
- TestPlan 不包含固定 Demo ID/请求；
- 至少一个原生检查和一组针对 recall channel 的生成测试实际执行；
- 报告包含可打开的原始证据链接；
- 业务源码无修改、无 commit、无 push；
- 最终门禁结论与证据一致。

## 10. 测试策略

### 单元测试

- runtime 配置与自动发现；
- ACP 消息路由、并发请求、update、permission、cancel、timeout 和进程退出；
- TestPlan schema、路径 jail、命令 allowlist 和 env 过滤；
- plan 合并、去重和 risk coverage；
- base/head 归因；
- evidence 脱敏与报告链接；
- `#1684` 预期风险的离线 fixture 规划测试。

### 集成测试

- 启动 fake stdio ACP agent，走 initialize → session/new → prompt → update → response；
- 在临时 git 仓库执行 Workspace Manager 和 head-only/base-head；
- 生成临时 Playwright 测试，运行 API mock 并验证附件；
- OpenAI-compatible fake server 返回合法/非法结构化响应；
- CLI exit code 与质量门禁一致。

### 真实烟测

- 本机 `codebuddy --version` 和 ACP initialize/session/prompt；
- `bk-aidev#1684` 端到端执行；
- 现有 Demo Shop 作为回归，确保新架构没有丢失后端/API/browser/mock 演示能力。

## 11. 实施分解

为降低一次性改造风险，实施按依赖顺序拆成三个可独立验证的阶段：

1. Runtime：统一 `AgentRuntime`，实现官方 ACP stdio CodeBuddy 适配和现有 LLM API 适配；
2. Generic Execution：Workspace Manager、Repository Scanner、TestPlan、Materializer、Runner Registry 和证据模型；
3. Acceptance：将 workflow/report/quality gate 迁移到新模型，补齐 `#1684` fixture、真实 PR 执行和文档。

每个阶段都保留现有规则 fallback 和 Demo 回归，不通过验收不得进入下一阶段。

## 12. 非目标

首版不包含：

- 常驻 Web 管理后台；
- 自动修改业务源码或自动修复产品缺陷；
- 自动提交、推送或回写 PR 评论；
- CodeBuddy Teams 私有 `_meta` 扩展；
- ACP HTTP/WebSocket transport；
- 线上定时巡检和生产流量回放；
- 自动更新视觉基线；
- 把 API mock 结果冒充真实后端集成结果。

## 13. 参考

- [ianvs-acp](https://github.com/robinfai/ianvs-acp)：仅参考客户端分层思想；根仓库无许可证，不复制源码；
- [Agent Client Protocol](https://agentclientprotocol.com/)；
- [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)；
- [CodeBuddy ACP 文档](https://www.codebuddy.ai/docs/cli/acp)；
- [CodeBuddy CLI 文档](https://www.codebuddy.ai/docs/cli/cli-reference)；
- [Playwright API Testing](https://playwright.dev/docs/api-testing)；
- [Playwright Reporters](https://playwright.dev/docs/test-reporters)；
- [Playwright Trace Viewer](https://playwright.dev/docs/trace-viewer)。
