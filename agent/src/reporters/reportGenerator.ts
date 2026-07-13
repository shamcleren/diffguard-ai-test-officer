import type {
  ChangeAnalysis,
  Decision,
  DeployContract,
  EvidenceBundle,
  FailureAnalysisItem,
  RuntimeProcessEvidence,
  TestMatrixItem,
  VerificationGap,
} from '../types.js';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { ProjectDetection } from '../detectors/projectDetector.js';

export interface ReportInput {
  decision: Decision;
  context: CollectedContext;
  contract: DeployContract;
  changeAnalysis: ChangeAnalysis;
  matrix: TestMatrixItem[];
  evidence: EvidenceBundle;
  projectDetection?: ProjectDetection;
  verificationGaps?: VerificationGap[];
  decisionReasons?: string[];
  artifactPaths?: Readonly<Record<string, string>>;
}

export function generateReport(input: ReportInput): string {
  const passed = input.matrix.filter((item) => item.status === 'passed').length;
  const failed = input.matrix.filter((item) => item.status === 'failed').length;
  const skipped = input.matrix.filter((item) => item.status === 'skipped').length;
  const notRun = input.matrix.filter((item) => item.status === 'not_run').length;
  const outDir = input.context.rawInput.outDir;

  return `# DiffGuard 测试报告

## 决策结论

**${input.decision}**

本次运行共生成 ${input.matrix.length} 个测试矩阵项：通过 ${passed}，失败 ${failed}，跳过 ${skipped}，未运行 ${notRun}。

### 决策依据

${renderDecisionReasons(input.decisionReasons)}

### 验证缺口

${renderVerificationGaps(input.verificationGaps)}

## 变更摘要

${input.changeAnalysis.summary}

风险等级：**${input.changeAnalysis.riskLevel}**

### 风险原因

${input.changeAnalysis.riskReasons.map((reason) => `- ${reason}`).join('\n') || '- 暂未识别明确风险原因'}

## 影响范围

### 变更文件

| 文件 | 类型 | 风险 | 原因 |
|---|---|---:|---|
${input.changeAnalysis.changedFiles.map((file) => `| ${file.path} | ${file.role} | ${file.risk} | ${file.reason} |`).join('\n') || '| 暂未识别 | unknown | low | 无 |'}

### 影响接口

${input.changeAnalysis.impactedApis.map((api) => `- ${api}`).join('\n') || '- 暂未识别'}

### 影响页面 / 用户路径

${[...input.changeAnalysis.impactedPages, ...input.changeAnalysis.impactedJourneys].map((item) => `- ${item}`).join('\n') || '- 暂未识别'}

## 测试矩阵结果

| ID | 来源 | 风险 | 层级 | 结论 | 失败分类 | 验证目标 |
|---|---|---:|---|---|---|---|
${input.matrix.map((item) => `| ${item.id} | ${item.source} | ${item.risk} | ${item.layers.join(', ')} | ${item.status} | ${item.failureCategory ?? '-'} | ${item.claim} |`).join('\n')}

## 失败项

${renderFailures(input.matrix)}

## 失败归因

${renderFailureAnalysis(input.evidence.failureAnalysis ?? [])}

## 证据包

- testRunId: \`${input.evidence.testRunId}\`
- project detection: \`${outDir}/project-detection.json\`
- test matrix: \`${outDir}/test-matrix.json\`
- evidence bundle: \`${outDir}/evidence-bundle.json\`
- failure analysis: \`${outDir}/failure-analysis.json\`
- quality gate: \`${outDir}/quality-gate.json\`
${renderGenericArtifactMarkdown(input.artifactPaths)}

### 项目识别

${renderProjectDetection(input.projectDetection)}

### 关键证据索引

${renderEvidenceIndex(input.evidence)}

## 部署契约摘要

- app: ${input.contract.app.name}
- deploy: ${input.contract.deploy.type}
- healthCheck: ${input.contract.healthCheck?.url ?? 'N/A'}
- apiBaseUrl: ${input.contract.entrypoints.api?.baseUrl ?? 'N/A'}
- webBaseUrl: ${input.contract.entrypoints.web?.baseUrl ?? 'N/A'}

## 改造建议

### 业务修复建议

${renderBusinessSuggestions(input)}

### 可观测性改造建议

${renderObservabilitySuggestions(input)}

## 可复现命令

### Dry-run 兜底

\`\`\`bash
npm run demo
cat reports/report.md
\`\`\`

### 真实执行

\`\`\`bash
npm run dev
npm run demo:execute
cat reports/report.md
npx playwright show-trace test-results/**/trace.zip
\`\`\`
`;
}

export function generateHtmlReport(input: ReportInput): string {
  const stats = summarizeMatrix(input.matrix);
  const outDir = input.context.rawInput.outDir;
  const impactedPagesAndJourneys = [...input.changeAnalysis.impactedPages, ...input.changeAnalysis.impactedJourneys];

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.contract.app.name)} DiffGuard 测试报告</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-alt: #f0f4f8;
      --text: #17202a;
      --muted: #5c6b7a;
      --border: #d7dee7;
      --accent: #2563eb;
      --success: #15803d;
      --warning: #b45309;
      --danger: #b91c1c;
      --unknown: #64748b;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.55;
    }

    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    .page-header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 28px 32px 24px;
    }

    .page-header h1 {
      margin: 0 0 12px;
      font-size: 28px;
      line-height: 1.2;
      letter-spacing: 0;
    }

    .meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin: 0;
      padding: 0;
      list-style: none;
      color: var(--muted);
      font-size: 14px;
    }

    .meta li {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 4px 8px;
      background: var(--surface-alt);
    }

    main {
      max-width: 1180px;
      margin: 0 auto;
      padding: 24px 20px 48px;
    }

    section {
      margin: 0 0 24px;
      padding: 20px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
    }

    h2 {
      margin: 0 0 14px;
      font-size: 20px;
      line-height: 1.25;
      letter-spacing: 0;
    }

    h3 {
      margin: 18px 0 8px;
      font-size: 16px;
      line-height: 1.3;
      letter-spacing: 0;
    }

    p { margin: 0 0 12px; }
    ul { margin: 0 0 12px; padding-left: 20px; }

    pre {
      margin: 8px 0 0;
      overflow: auto;
      padding: 10px;
      border-radius: 6px;
      background: #111827;
      color: #e5e7eb;
      font-size: 12px;
      line-height: 1.45;
      white-space: pre-wrap;
      word-break: break-word;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      margin: 8px 0 0;
      font-size: 14px;
    }

    th, td {
      padding: 9px 10px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }

    th {
      background: var(--surface-alt);
      color: #334155;
      font-weight: 650;
    }

    .decision {
      display: inline-flex;
      align-items: center;
      min-height: 32px;
      padding: 4px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      font-weight: 700;
      background: var(--surface-alt);
    }

    .summary-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 10px;
      margin: 16px 0 0;
    }

    .stat {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      background: var(--surface-alt);
    }

    .stat strong {
      display: block;
      font-size: 22px;
      line-height: 1.15;
    }

    .stat span {
      color: var(--muted);
      font-size: 13px;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      padding: 2px 8px;
      border-radius: 999px;
      color: #fff;
      font-size: 12px;
      font-weight: 650;
      white-space: nowrap;
    }

    .badge-high, .badge-failed { background: var(--danger); }
    .badge-medium, .badge-skipped, .badge-not_run { background: var(--warning); }
    .badge-low, .badge-passed { background: var(--success); }
    .badge-unknown { background: var(--unknown); }

    .callout {
      border: 1px solid var(--border);
      border-left-width: 4px;
      border-radius: 8px;
      padding: 12px;
      margin: 10px 0 0;
      background: #fbfcfe;
    }

    .callout-blocking { border-left-color: var(--danger); }
    .callout-warning { border-left-color: var(--warning); }

    .artifact-list {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
      margin: 8px 0 0;
      padding: 0;
      list-style: none;
    }

    .artifact-list li {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      background: var(--surface-alt);
    }

    .evidence-item {
      border-top: 1px solid var(--border);
      padding-top: 14px;
      margin-top: 14px;
    }

    .process {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      margin: 8px 0 0;
      background: #fbfcfe;
    }

    .muted { color: var(--muted); }
    .nowrap { white-space: nowrap; }
  </style>
</head>
<body>
  <header class="page-header">
    <h1>DiffGuard 测试报告</h1>
    <ul class="meta">
      <li>应用：${escapeHtml(input.contract.app.name)}</li>
      <li>测试运行：${escapeHtml(input.evidence.testRunId)}</li>
      <li>来源：${escapeHtml(input.context.source?.url ?? input.context.rawInput.diffPath ?? 'local diff')}</li>
      <li>生成时间：${escapeHtml(input.evidence.createdAt)}</li>
    </ul>
  </header>
  <main>
    <section>
      <h2>决策结论</h2>
      <p><span class="decision">${escapeHtml(input.decision)}</span></p>
      <p>本次运行共生成 ${input.matrix.length} 个测试矩阵项：通过 ${stats.passed}，失败 ${stats.failed}，跳过 ${stats.skipped}，未运行 ${stats.notRun}。</p>
      <h3>决策依据</h3>
      ${renderHtmlDecisionReasons(input.decisionReasons)}
      <div class="summary-grid">
        ${renderHtmlStat('通过', stats.passed)}
        ${renderHtmlStat('失败', stats.failed)}
        ${renderHtmlStat('跳过', stats.skipped)}
        ${renderHtmlStat('未运行', stats.notRun)}
      </div>
    </section>

    <section>
      <h2>验证缺口</h2>
      ${renderHtmlVerificationGaps(input.verificationGaps)}
    </section>

    <section>
      <h2>变更摘要</h2>
      <p>${escapeHtml(input.changeAnalysis.summary)}</p>
      <p>风险等级：${renderRiskBadge(input.changeAnalysis.riskLevel)}</p>
      <h3>风险原因</h3>
      ${renderHtmlList(input.changeAnalysis.riskReasons, '暂未识别明确风险原因')}
    </section>

    <section>
      <h2>影响范围</h2>
      <h3>变更文件</h3>
      ${renderHtmlChangedFiles(input.changeAnalysis.changedFiles)}
      <h3>影响接口</h3>
      ${renderHtmlList(input.changeAnalysis.impactedApis, '暂未识别')}
      <h3>影响页面 / 用户路径</h3>
      ${renderHtmlList(impactedPagesAndJourneys, '暂未识别')}
    </section>

    <section>
      <h2>测试矩阵结果</h2>
      ${renderHtmlMatrix(input.matrix)}
    </section>

    <section>
      <h2>失败项</h2>
      ${renderHtmlFailures(input.matrix)}
    </section>

    <section>
      <h2>失败归因</h2>
      ${renderHtmlFailureAnalysis(input.evidence.failureAnalysis ?? [])}
    </section>

    <section>
      <h2>证据包</h2>
      <ul class="artifact-list">
        ${renderArtifactLink('project detection', `${outDir}/project-detection.json`)}
        ${renderArtifactLink('test matrix', `${outDir}/test-matrix.json`)}
        ${renderArtifactLink('evidence bundle', `${outDir}/evidence-bundle.json`)}
        ${renderArtifactLink('failure analysis', `${outDir}/failure-analysis.json`)}
        ${renderArtifactLink('quality gate', `${outDir}/quality-gate.json`)}
        ${renderGenericArtifactLinks(input.artifactPaths)}
      </ul>
      <h3>项目识别</h3>
      ${renderHtmlProjectDetection(input.projectDetection)}
      <h3>关键证据索引</h3>
      ${renderHtmlEvidenceIndex(input.evidence)}
    </section>

    <section>
      <h2>部署契约摘要</h2>
      <ul>
        <li>app: ${escapeHtml(input.contract.app.name)}</li>
        <li>deploy: ${escapeHtml(input.contract.deploy.type)}</li>
        <li>healthCheck: ${escapeHtml(input.contract.healthCheck?.url ?? 'N/A')}</li>
        <li>apiBaseUrl: ${escapeHtml(input.contract.entrypoints.api?.baseUrl ?? 'N/A')}</li>
        <li>webBaseUrl: ${escapeHtml(input.contract.entrypoints.web?.baseUrl ?? 'N/A')}</li>
      </ul>
    </section>

    <section>
      <h2>改造建议</h2>
      <h3>业务修复建议</h3>
      ${renderHtmlMultiline(renderBusinessSuggestions(input))}
      <h3>可观测性改造建议</h3>
      ${renderHtmlMultiline(renderObservabilitySuggestions(input))}
    </section>

    <section>
      <h2>可复现命令</h2>
      <h3>Dry-run 兜底</h3>
      <pre>npm run demo
cat reports/report.md</pre>
      <h3>真实执行</h3>
      <pre>npm run dev
npm run demo:execute
cat reports/report.md
npx playwright show-trace test-results/**/trace.zip</pre>
    </section>
  </main>
</body>
</html>
`;
}

function renderFailures(matrix: TestMatrixItem[]): string {
  const failures = matrix.filter((item) => item.status === 'failed');
  if (failures.length === 0) return '无。';

  return failures.map((item) => `### ${item.id}: ${item.claim}

- 风险等级：${item.risk}
- 验证层级：${item.layers.join(', ')}
- 验证方法：${item.method}
- 预期 Oracle：${item.oracle}
- 失败分类：${item.failureCategory ?? 'unknown'}
- 失败原因：${item.failureReason ?? '未知'}
- 修复建议：${item.fixSuggestion ?? '见失败归因章节'}
`).join('\n');
}

function renderDecisionReasons(reasons: string[] | undefined): string {
  if (!reasons?.length) return '- 未记录额外决策依据';
  return reasons.map((reason) => `- ${reason}`).join('\n');
}

function renderVerificationGaps(gaps: VerificationGap[] | undefined): string {
  if (!gaps?.length) return '无阻断级验证缺口。';

  return gaps.map((gap) => `- [${gap.severity}] ${gap.title}: ${gap.detail}`).join('\n');
}

function renderProjectDetection(detection: ProjectDetection | undefined): string {
  if (!detection) return '未记录项目识别结果。';

  const components = detection.components.length
    ? detection.components.map((component) => `  - ${component.id}: ${component.runtime}/${component.role}, root=${component.root}, confidence=${component.confidence}`).join('\n')
    : '  - 未识别组件';

  return [
    `- primaryRuntime: ${detection.primaryRuntime}`,
    `- confidence: ${detection.confidence}`,
    '- components:',
    components,
  ].join('\n');
}

function renderFailureAnalysis(items: FailureAnalysisItem[]): string {
  if (items.length === 0) return '无失败项。';

  return items.map((item) => `### ${item.caseId}

- 分类：${item.category}
- 结论：${item.conclusion}
- 证据：
${item.evidence.map((evidence) => `  - ${evidence}`).join('\n')}
- 疑似文件：${item.suspectedFiles.length > 0 ? item.suspectedFiles.join(', ') : '未定位'}
- 建议修复：
${item.suggestedFixes.map((fix) => `  - ${fix}`).join('\n')}
`).join('\n');
}

function renderEvidenceIndex(bundle: EvidenceBundle): string {
  return bundle.evidence.map((item) => {
    const parts: string[] = [];
    if (item.artifacts.apiCalls?.length) parts.push(`API calls=${item.artifacts.apiCalls.length}`);
    if (item.artifacts.screenshots?.length) parts.push(`screenshots=${item.artifacts.screenshots.join(', ')}`);
    if (item.artifacts.playwrightTrace) parts.push(`trace=${item.artifacts.playwrightTrace}`);
    if (item.artifacts.video) parts.push(`video=${item.artifacts.video}`);
    if (item.artifacts.mockRequests?.length) parts.push(`mockRequests=${item.artifacts.mockRequests.length}`);
    if (item.artifacts.process) parts.push(`processExit=${String(item.artifacts.process.exitCode ?? '-')}`);
    if (item.artifacts.processes?.length) parts.push(`processes=${item.artifacts.processes.length}`);
    return `- ${item.caseId}: ${parts.join('; ') || 'no artifact'}`;
  }).join('\n');
}

function renderBusinessSuggestions(input: {
  context: CollectedContext;
  changeAnalysis: ChangeAnalysis;
}): string {
  const isDemoShopCoupon = input.changeAnalysis.riskReasons.some((reason) => reason.includes('优惠券'))
    || input.context.changedPaths.some((path) => path.startsWith('apps/demo-shop-'));
  if (isDemoShopCoupon) {
    return [
      '1. 明确优惠券与会员折扣的计算顺序，并在后端统一实现。',
      '2. 结算页不要重复实现价格公式，应统一消费订单预览 API 返回值。',
      '3. 金额计算增加边界测试：未满门槛、满门槛、VIP、普通用户、金额下限。',
    ].join('\n');
  }

  return [
    '1. 为目标仓库补充 `test.command` 或语言执行器契约，让 DiffGuard 可以运行项目原生测试。',
    '2. 根据变更文件所在模块补齐单元测试、集成测试或静态检查证据。',
    '3. 对高风险关键词命中的变更增加人工 review gate，避免未验证风险直接合并。',
  ].join('\n');
}

function renderObservabilitySuggestions(input: {
  context: CollectedContext;
  changeAnalysis: ChangeAnalysis;
}): string {
  const isDemoShopCoupon = input.changeAnalysis.riskReasons.some((reason) => reason.includes('优惠券'))
    || input.context.changedPaths.some((path) => path.startsWith('apps/demo-shop-'));
  if (isDemoShopCoupon) {
    return [
      '1. 所有测试请求注入 `x-ai-test-run-id`。',
      '2. 在金额计算函数日志中记录 originalPrice、couponDiscount、memberDiscount、finalPrice。',
      '3. 如果接入 OTel，在 OrderPreview、CouponService、PaymentClient span 中写入业务字段。',
    ].join('\n');
  }

  return [
    '1. 所有自动验证请求或任务执行日志都携带 `x-ai-test-run-id`。',
    '2. 在受影响模块记录关键输入、输出、错误码和耗时，便于按 PR run 关联证据。',
    '3. 如果目标系统已接入 OTel，将变更模块、任务名和 PR 编号写入 span attributes。',
  ].join('\n');
}

function summarizeMatrix(matrix: TestMatrixItem[]): { passed: number; failed: number; skipped: number; notRun: number } {
  return {
    passed: matrix.filter((item) => item.status === 'passed').length,
    failed: matrix.filter((item) => item.status === 'failed').length,
    skipped: matrix.filter((item) => item.status === 'skipped').length,
    notRun: matrix.filter((item) => item.status === 'not_run').length,
  };
}

function renderHtmlStat(label: string, value: number): string {
  return `<div class="stat"><strong>${value}</strong><span>${escapeHtml(label)}</span></div>`;
}

function renderHtmlDecisionReasons(reasons: string[] | undefined): string {
  return renderHtmlList(reasons ?? [], '未记录额外决策依据');
}

function renderHtmlVerificationGaps(gaps: VerificationGap[] | undefined): string {
  if (!gaps?.length) return '<p>无阻断级验证缺口。</p>';

  return gaps.map((gap) => `<article class="callout callout-${escapeHtml(gap.severity)}">
  <h3>${escapeHtml(gap.title)} <span class="badge badge-${gap.severity === 'blocking' ? 'failed' : 'skipped'}">${escapeHtml(gap.severity)}</span></h3>
  <p>${escapeHtml(gap.detail)}</p>
  ${gap.relatedRisk ? `<p class="muted">关联风险：${escapeHtml(gap.relatedRisk)}</p>` : ''}
</article>`).join('');
}

function renderHtmlProjectDetection(detection: ProjectDetection | undefined): string {
  if (!detection) return '<p class="muted">未记录项目识别结果。</p>';

  const components = detection.components.length
    ? `<table>
  <thead><tr><th>组件</th><th>角色</th><th>运行时</th><th>根目录</th><th>置信度</th><th>证据</th></tr></thead>
  <tbody>
    ${detection.components.map((component) => `<tr>
      <td>${escapeHtml(component.id)}</td>
      <td>${escapeHtml(component.role)}</td>
      <td>${escapeHtml(component.runtime)}</td>
      <td>${escapeHtml(component.root)}</td>
      <td>${escapeHtml(component.confidence)}</td>
      <td>${escapeHtml(component.evidence.join(', '))}</td>
    </tr>`).join('')}
  </tbody>
</table>`
    : '<p class="muted">未识别组件。</p>';

  return `<p>primaryRuntime: <strong>${escapeHtml(detection.primaryRuntime)}</strong>，confidence: <strong>${escapeHtml(detection.confidence)}</strong></p>
${components}
${renderHtmlList(detection.notes, '无额外说明')}`;
}

function renderHtmlList(items: string[], emptyText: string): string {
  if (items.length === 0) return `<p class="muted">${escapeHtml(emptyText)}</p>`;
  return `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

function renderHtmlChangedFiles(files: ChangeAnalysis['changedFiles']): string {
  const rows = files.length > 0
    ? files
    : [{ path: '暂未识别', role: 'unknown', risk: 'low', reason: '无', changeType: 'unknown' } satisfies ChangeAnalysis['changedFiles'][number]];

  return `<table>
  <thead>
    <tr><th>文件</th><th>类型</th><th>风险</th><th>原因</th></tr>
  </thead>
  <tbody>
    ${rows.map((file) => `<tr>
      <td>${escapeHtml(file.path)}</td>
      <td>${escapeHtml(file.role)}</td>
      <td>${renderRiskBadge(file.risk)}</td>
      <td>${escapeHtml(file.reason)}</td>
    </tr>`).join('')}
  </tbody>
</table>`;
}

function renderHtmlMatrix(matrix: TestMatrixItem[]): string {
  if (matrix.length === 0) return '<p class="muted">暂无测试矩阵项。</p>';

  return `<table>
  <thead>
    <tr><th>ID</th><th>来源</th><th>风险</th><th>层级</th><th>结论</th><th>失败分类</th><th>验证目标</th></tr>
  </thead>
  <tbody>
    ${matrix.map((item) => `<tr>
      <td class="nowrap">${escapeHtml(item.id)}</td>
      <td>${escapeHtml(item.source)}</td>
      <td>${renderRiskBadge(item.risk)}</td>
      <td>${escapeHtml(item.layers.join(', '))}</td>
      <td>${renderStatusBadge(item.status)}</td>
      <td>${escapeHtml(item.failureCategory ?? '-')}</td>
      <td>${escapeHtml(item.claim)}</td>
    </tr>`).join('')}
  </tbody>
</table>`;
}

function renderHtmlFailures(matrix: TestMatrixItem[]): string {
  const failures = matrix.filter((item) => item.status === 'failed');
  if (failures.length === 0) return '<p>无。</p>';

  return failures.map((item) => `<article class="evidence-item">
  <h3>${escapeHtml(item.id)}: ${escapeHtml(item.claim)}</h3>
  <ul>
    <li>风险等级：${renderRiskBadge(item.risk)}</li>
    <li>验证层级：${escapeHtml(item.layers.join(', '))}</li>
    <li>验证方法：${escapeHtml(item.method)}</li>
    <li>预期 Oracle：${escapeHtml(item.oracle)}</li>
    <li>失败分类：${escapeHtml(item.failureCategory ?? 'unknown')}</li>
    <li>失败原因：${escapeHtml(item.failureReason ?? '未知')}</li>
    <li>修复建议：${escapeHtml(item.fixSuggestion ?? '见失败归因章节')}</li>
  </ul>
</article>`).join('');
}

function renderHtmlFailureAnalysis(items: FailureAnalysisItem[]): string {
  if (items.length === 0) return '<p>无失败项。</p>';

  return items.map((item) => `<article class="evidence-item">
  <h3>${escapeHtml(item.caseId)}</h3>
  <ul>
    <li>分类：${escapeHtml(item.category)}</li>
    <li>结论：${escapeHtml(item.conclusion)}</li>
    <li>疑似文件：${escapeHtml(item.suspectedFiles.length > 0 ? item.suspectedFiles.join(', ') : '未定位')}</li>
  </ul>
  <h3>证据</h3>
  ${renderHtmlList(item.evidence, '无')}
  <h3>建议修复</h3>
  ${renderHtmlList(item.suggestedFixes, '无')}
</article>`).join('');
}

function renderHtmlEvidenceIndex(bundle: EvidenceBundle): string {
  if (bundle.evidence.length === 0) return '<p class="muted">暂无证据。</p>';

  const seenProcesses = new Map<string, string>();
  return bundle.evidence.map((item) => {
    const parts: string[] = [];
    if (item.artifacts.apiCalls?.length) parts.push(`API calls=${item.artifacts.apiCalls.length}`);
    if (item.artifacts.screenshots?.length) parts.push(`screenshots=${item.artifacts.screenshots.join(', ')}`);
    if (item.artifacts.playwrightTrace) parts.push(`trace=${item.artifacts.playwrightTrace}`);
    if (item.artifacts.video) parts.push(`video=${item.artifacts.video}`);
    if (item.artifacts.mockRequests?.length) parts.push(`mockRequests=${item.artifacts.mockRequests.length}`);
    if (item.artifacts.process) parts.push(`processExit=${String(item.artifacts.process.exitCode ?? '-')}`);
    if (item.artifacts.processes?.length) parts.push(`processes=${item.artifacts.processes.length}`);

    const processes = [
      ...(item.artifacts.process ? [item.artifacts.process] : []),
      ...(item.artifacts.processes ?? []),
    ];
    const processSignature = signatureForProcesses(processes);
    const reusedFrom = processSignature ? seenProcesses.get(processSignature) : undefined;
    if (processSignature && !reusedFrom) seenProcesses.set(processSignature, item.caseId);
    if (reusedFrom) parts.push(`reusesProcessEvidence=${reusedFrom}`);

    return `<article class="evidence-item">
  <h3>${escapeHtml(item.caseId)} ${renderStatusBadge(item.status)}</h3>
  ${renderHtmlList(parts, 'no artifact')}
  ${reusedFrom ? `<p class="muted">复用 ${escapeHtml(reusedFrom)} 的原生执行证据。</p>` : renderHtmlProcessEvidence(processes)}
</article>`;
  }).join('');
}

function signatureForProcesses(processes: RuntimeProcessEvidence[]): string | undefined {
  if (processes.length === 0) return undefined;
  return JSON.stringify(processes.map((process) => ({
    command: process.command,
    exitCode: process.exitCode,
    stage: process.stage,
    stdoutTail: process.stdoutTail,
    stderrTail: process.stderrTail,
  })));
}

function renderHtmlProcessEvidence(processes: RuntimeProcessEvidence[]): string {
  if (processes.length === 0) return '';
  return `<h3>执行过程</h3>${processes.map(renderHtmlProcess).join('')}`;
}

function renderHtmlProcess(process: RuntimeProcessEvidence): string {
  const stdoutSummary = summarizeProcessOutput(process.stdoutTail);
  const stderrSummary = summarizeProcessOutput(process.stderrTail);
  const stdout = process.stdoutTail ? `<details><summary>stdout tail${stdoutSummary ? `: ${escapeHtml(stdoutSummary)}` : ''}</summary><pre>${escapeHtml(process.stdoutTail)}</pre></details>` : '';
  const stderr = process.stderrTail ? `<details><summary>stderr tail${stderrSummary ? `: ${escapeHtml(stderrSummary)}` : ''}</summary><pre>${escapeHtml(process.stderrTail)}</pre></details>` : '';

  return `<div class="process">
  <p><strong>${escapeHtml(process.stage ?? 'process')}</strong> exit=${escapeHtml(process.exitCode)}</p>
  <pre>${escapeHtml(process.command)}</pre>
  ${stdout}
  ${stderr}
</div>`;
}

function summarizeProcessOutput(output: string | undefined): string {
  if (!output) return '';
  const passMatch = output.match(/=+\s*(\d+)\s+passed(?:,\s*(\d+)\s+warnings?)?/i);
  if (passMatch) {
    return `${passMatch[1]} passed${passMatch[2] ? `, ${passMatch[2]} warnings` : ''}`;
  }

  const installedMatch = output.match(/Installed\s+(\d+)\s+packages/i);
  if (installedMatch) return `installed ${installedMatch[1]} packages`;

  return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 100) ?? '';
}

function renderHtmlMultiline(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return '<p class="muted">无。</p>';
  return `<ol>${lines.map((line) => `<li>${escapeHtml(line.replace(/^\d+\.\s*/, ''))}</li>`).join('')}</ol>`;
}

function renderArtifactLink(label: string, path: string): string {
  const href = path.split(/[\\/]/).pop() ?? path;
  return `<li><span class="muted">${escapeHtml(label)}：</span><a href="${escapeHtml(href)}">${escapeHtml(path)}</a></li>`;
}

function renderGenericArtifactMarkdown(paths: Readonly<Record<string, string>> | undefined): string {
  if (!paths) return '';
  return Object.entries(paths)
    .filter(([key]) => !['reportPath', 'htmlReportPath'].includes(key))
    .map(([key, path]) => `- ${key}: \`${path}\``)
    .join('\n');
}

function renderGenericArtifactLinks(paths: Readonly<Record<string, string>> | undefined): string {
  if (!paths) return '';
  return Object.entries(paths)
    .filter(([key]) => !['reportPath', 'htmlReportPath'].includes(key))
    .map(([key, path]) => renderArtifactLink(key, path))
    .join('\n        ');
}

function renderRiskBadge(risk: TestMatrixItem['risk']): string {
  return `<span class="badge badge-${risk}">${escapeHtml(risk)}</span>`;
}

function renderStatusBadge(status: TestMatrixItem['status']): string {
  return `<span class="badge badge-${status}">${escapeHtml(status)}</span>`;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
