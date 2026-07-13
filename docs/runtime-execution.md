# Runtime Execution v0.2

## 新增能力

v0.2 将 DiffGuard 从 dry-run 闭环推进到真实执行闭环。

```text
API Executor
Browser Executor
WireMock Verifier
Failure Analyzer
Runtime Evidence Bundle
```

## 运行命令

### 兜底 dry-run

```bash
npm run demo
```

### GitHub PR dry-run

```bash
npm run agent -- run \
  --pr-url https://github.com/TencentBlueKing/bkmonitor-datalink/pulls \
  --contract ai-test.yaml \
  --mode dry-run \
  --llm auto
```

### 真实执行

```bash
npm run dev
# 新开终端
npx playwright install chromium
npm run demo:execute
```

## 执行矩阵

| ID | Executor | 行为 | 预期 |
|---|---|---|---|
| M-001 | API Executor | 调用 `POST /api/orders/preview` | 预期 76，当前真实返回 75，失败 |
| M-002 | Browser Executor | 调度 Playwright 打开结算页 | 页面最终金额不满足 Oracle，失败 |
| M-003 | API Executor | 构造低金额订单 | `finalPrice >= 0` |
| M-004 | API Executor | 构造无优惠普通订单 | `finalPrice = 100` |
| M-005 | WireMock Verifier | 创建订单并查 request journal | 支付 mock 收到 amount |
| M-006 | Observability Probe | 注入 testRunId / traceparent | 可用于日志和 trace 关联 |

## 输出物

```text
reports/project-detection.json
reports/test-matrix.json
reports/evidence-bundle.json
reports/failure-analysis.json
reports/report.md
playwright-report/index.html
test-results/**/trace.zip
```

## 失败归因规则

| 失败类型 | 分类 | 处理 |
|---|---|---|
| API 连接失败 | environment | 提示启动 `npm run dev` |
| API 200 但业务值不符合 Oracle | business | 归因到业务代码 |
| Playwright 无法连接页面 | environment | 提示检查 web / api 服务 |
| Playwright 断言失败 | business | 归因到前后端一致性或业务规则 |
| WireMock journal 读取失败 | mock | 提示检查 mock 服务 |
| 支付 amount 不一致 | business | 归因到订单金额透传 |

## 当前已知限制

1. 浏览器 trace 路径目前以 glob 形式记录：`test-results/**/trace.zip`。
2. OTel collector 查询仍是预留接口，当前只注入 `x-ai-test-run-id` 和 `traceparent`。
3. commit range 输入仍待接入；GitHub PR URL 已支持。
4. UI timeline 仍待实现。

## 通用 PR / MR 执行入口

传入外部 PR/MR 时使用 `--contract auto`，Scanner 会从隔离的 head checkout 推断项目组件、包管理器、命令和入口；未知信息会变成验证缺口，不会套用 Demo Shop 的地址或命令。

```bash
npm run agent -- run \
  --pr-url https://github.com/TencentBlueKing/bk-aidev/pull/1684 \
  --contract auto \
  --mode dry-run \
  --runtime auto \
  --llm auto \
  --browser-mock deny \
  --out reports/pr-1684
```

`--mode dry-run` 只生成和验证 TestPlan，不执行 action；`--mode execute` 才调度 native、HTTP、browser 和 mock runner。`--browser-mock allow` 只放宽已通过 TestPlan/契约校验的同源 route mock，不能把真实后端不可用标成通过；报告必须保留 blocking verification gap。

## Runtime 优先级与 ACP 权限

`--runtime auto` 的选择顺序是：本机 `codebuddy --acp` → 已配置的 OpenAI-compatible API → disabled deterministic runtime。显式 `--runtime codebuddy-acp` 找不到可执行文件或 ACP 握手失败时会阻断 required runtime；显式 `--runtime openai-compatible` 则要求可用 API。`--runtime off` 完全关闭模型调用。

可用本机 CodeBuddy 时：

```bash
CODEBUDDY_COMMAND=/path/to/codebuddy \
  npm run agent -- run \
    --pr-url https://github.com/TencentBlueKing/bk-aidev/pull/1684 \
    --contract auto --mode execute --runtime codebuddy-acp \
    --browser-mock allow --out reports/pr-1684
```

ACP 客户端只声明协议、会话和 prompt 能力，不代理文件系统或终端；所有权限请求默认拒绝并记录。模型只能返回 schema 校验后的结构化 TestPlan，不能直接写业务源码、执行任意命令、提交或推送。生成的 test/fixture/mock 文件由 workspace materializer 写入 `.diffguard/generated`，用于审阅或经显式 action 映射后执行。

## PR#1684 验收脚本

```bash
# offline-runtime dry-run：关闭 ACP/LLM，不执行动作；仍只读拉取 PR 元数据和 diff
npm run accept:pr1684

# 可选真实 ACP + execute；缺少 CodeBuddy 时输出 SKIP，不伪造成功
DIFFGUARD_ACCEPT_LIVE=1 CODEBUDDY_COMMAND=codebuddy npm run accept:pr1684
```

脚本默认写入 `reports/pr-1684-offline`；live 阶段写入 `reports/pr-1684`。设置 `DIFFGUARD_ACCEPT_LIVE_REQUIRED=1` 可将缺少 CodeBuddy 可执行文件视为失败。`--runtime auto` 允许 CodeBuddy 缺失时回退 API，但 `--runtime codebuddy-acp` 不会静默替换 runtime。

## 通用产物与 CI 退出码

通用 workflow 在输出目录写入以下机器可读产物：

```text
run.json                 # 来源、revisions、runtime、decision、artifact 索引
test-plan.json           # schema/semantic contract 校验后的计划
agent-events.jsonl       # 有界、脱敏的 runtime 事件
permission-audit.jsonl   # permission 事件子集
generated-tests.patch    # test/fixture/mock 生成物的 bounded patch
junit.xml                # action 状态、失败分类和安全证据链接
evidence-bundle.json     # matrix、请求、进程和文件证据
quality-gate.json        # 结论、原因和 verification gaps
report.md / report.html  # 人工审阅报告
```

`npm run agent -- run ... --ci` 将 `不建议合并` 映射为退出码 1，`需要人工确认` 映射为退出码 2，`建议合并` 为 0。未使用 `--ci` 时只打印决策，便于本地检查。
