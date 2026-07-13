import type { CollectedContext } from '../collectors/contextCollector.js';
import type { ProjectDetection } from '../detectors/projectDetector.js';
import type { ChangeAnalysis, DeployContract, Decision, QualityGateResult, TestMatrixItem, VerificationGap } from '../types.js';
import type { TestPlan } from '../planners/testPlan.js';
import type { ActionResult } from '../executors/actionResult.js';

export interface QualityGateInput {
  matrix?: TestMatrixItem[];
  changeAnalysis?: ChangeAnalysis;
  projectDetection?: ProjectDetection;
  context?: CollectedContext;
  contract?: DeployContract;
  plan?: TestPlan;
  results?: readonly ActionResult[];
  gaps?: VerificationGap[];
}

interface RiskConcern {
  id: string;
  label: string;
  keywords: RegExp[];
}

const CONCERN_CATALOG: RiskConcern[] = [
  {
    id: 'auth',
    label: 'authorization / app_code 鉴权语义',
    keywords: [/authorization/i, /\bauth\b/i, /app[_-]?code/i, /鉴权/, /认证/],
  },
  {
    id: 'bkaisec',
    label: 'BKSecAI / 敏感内容检测',
    keywords: [/bkaisec/i, /content[_ -]?check/i, /sensitive/i, /敏感/, /内容检查/, /安全检测/],
  },
  {
    id: 'error-message',
    label: '上游错误消息与信息泄露',
    keywords: [/error/i, /message/i, /upstream/i, /错误/, /泄露/, /响应体/],
  },
  {
    id: 'header-label',
    label: 'header / label 透传语义',
    keywords: [/header/i, /label/i, /x-bkaisec/i, /标签/, /透传/],
  },
];

export function evaluateQualityGate(input: QualityGateInput): QualityGateResult {
  if (input.plan && input.results) return evaluateGenericQualityGate(input.plan, input.results, input.gaps ?? []);
  if (!input.matrix || !input.changeAnalysis) {
    return {
      decision: '需要人工确认',
      gaps: [{ id: 'gap-workflow-input', severity: 'blocking', title: '质量门禁输入不完整', detail: '缺少可评估的测试矩阵或通用 TestPlan 结果。' }],
      reasons: ['质量门禁输入不完整，无法自动判断。'],
    };
  }
  const matrix = input.matrix;
  const changeAnalysis = input.changeAnalysis;
  const gaps = [
    ...projectDetectionGaps(input),
    ...contractGaps(input),
    ...coverageGaps({ ...input, matrix, changeAnalysis }),
  ];
  const reasons: string[] = [];
  const highRiskFailures = matrix.filter((item) => item.risk === 'high' && item.status === 'failed');

  if (highRiskFailures.some((item) => isPrAttributableFailure(item.failureCategory))) {
    reasons.push('存在可归因到当前变更的高风险失败项。');
    return { decision: '不建议合并', gaps, reasons };
  }

  if (highRiskFailures.length > 0) {
    reasons.push('存在高风险失败项，但当前归因不足，需要人工确认。');
  }

  if (matrix.some((item) => item.risk === 'high' && (item.status === 'not_run' || item.status === 'skipped'))) {
    reasons.push('存在高风险矩阵项未执行或被跳过。');
  }

  const blockingGaps = gaps.filter((gap) => gap.severity === 'blocking');
  if (blockingGaps.length > 0) {
    reasons.push('存在阻断级验证缺口，不能给出建议合并。');
  }

  const decision: Decision = reasons.length > 0 ? '需要人工确认' : '建议合并';
  return {
    decision,
    gaps,
    reasons: reasons.length > 0 ? reasons : ['所有高风险矩阵项均通过，且未发现阻断级验证缺口。'],
  };
}

function evaluateGenericQualityGate(
  plan: TestPlan,
  results: readonly ActionResult[],
  suppliedGaps: readonly VerificationGap[],
): QualityGateResult {
  const gaps = [...suppliedGaps];
  if (plan.items.length === 0) {
    gaps.push({
      id: 'gap-empty-test-plan',
      severity: 'blocking',
      title: '没有可执行测试项',
      detail: 'TestPlan 没有任何可执行 action；缺少机器验证证据，不能自动放行。',
    });
    return {
      decision: '需要人工确认',
      gaps,
      reasons: ['TestPlan 为空，缺少可执行测试证据。'],
    };
  }
  const byId = new Map(results.map((result) => [result.id, result]));
  const highRisk = plan.items.filter((item) => item.risk.level === 'high');
  const reasons: string[] = [];
  let attributableFailure = false;

  for (const item of highRisk) {
    const result = byId.get(item.id);
    if (!result || result.status === 'not_run' || result.status === 'skipped') {
      gaps.push({
        id: `gap-${item.id}-not-run`, severity: 'blocking',
        title: '高风险测试未执行', detail: `高风险计划项 ${item.id} 未获得实际执行结果，不能自动放行。`, relatedRisk: item.risk.reason,
      });
      continue;
    }
    if (result.category === 'environment' || /(?:runtime|required|invalid|environment|unavailable)/i.test(result.reason ?? '')) {
      gaps.push({
        id: `gap-${item.id}-environment`, severity: 'blocking',
        title: '高风险运行环境不可用', detail: `计划项 ${item.id} 的实际运行环境或 required runtime 不可用：${result.reason ?? 'unknown'}。`, relatedRisk: item.risk.reason,
      });
      continue;
    }
    if (result.status === 'failed' && isPrAttributableFailure(result.category)) attributableFailure = true;
    if (result.status === 'failed' && !isPrAttributableFailure(result.category)) {
      gaps.push({
        id: `gap-${item.id}-unattributed-failure`, severity: 'blocking',
        title: '高风险失败无法自动归因', detail: `计划项 ${item.id} 失败分类为 ${result.category ?? 'unknown'}，无法证明是当前变更引入或已存在基线问题。`, relatedRisk: item.risk.reason,
      });
    }
    if (result.status === 'passed' && item.action.kind === 'mock' && /(?:real|integration|真实|集成)/i.test(`${item.source} ${item.oracle}`)) {
      gaps.push({
        id: `gap-${item.id}-mock-only`, severity: 'blocking',
        title: '仅有 Mock 证据', detail: `计划项 ${item.id} 要求真实集成验证，但实际仅执行了 Mock action。`, relatedRisk: item.risk.reason,
      });
    }
  }
  if (attributableFailure) {
    reasons.push('存在可归因到当前变更的高风险失败项。');
    return { decision: '不建议合并', gaps, reasons };
  }
  if (gaps.some((gap) => gap.severity === 'blocking')) {
    reasons.push('存在阻断级验证缺口，不能给出建议合并。');
    return { decision: '需要人工确认', gaps, reasons };
  }
  return {
    decision: '建议合并',
    gaps,
    reasons: ['所有高风险 TestPlan 项均有实际通过结果，且未发现阻断级验证缺口。'],
  };
}

function projectDetectionGaps(input: QualityGateInput): VerificationGap[] {
  const detection = input.projectDetection;
  if (!detection) return [];
  if (detection.primaryRuntime !== 'unknown' && detection.confidence >= 0.5) return [];

  return [{
    id: 'gap-project-detection',
    severity: 'blocking',
    title: '项目识别置信度不足',
    detail: `当前项目运行时识别为 ${detection.primaryRuntime}，置信度 ${detection.confidence}。自动测试矩阵可能没有覆盖目标项目真实构建和运行方式。`,
  }];
}

function contractGaps(input: QualityGateInput): VerificationGap[] {
  if (!input.context || !input.contract) return [];
  if (!isLikelyDemoContractMismatch(input.context, input.contract)) return [];

  return [{
    id: 'gap-contract-mismatch',
    severity: 'blocking',
    title: '部署契约可能不匹配目标项目',
    detail: `当前契约 app=${input.contract.app.name}，但输入来源是 ${input.context.source?.url ?? input.context.rawInput.prUrl ?? 'external source'}，变更文件也不属于 demo-shop。测试环境、健康检查和 API 入口可能指向了错误系统。`,
  }];
}

function coverageGaps(input: QualityGateInput): VerificationGap[] {
  const changeAnalysis = input.changeAnalysis;
  const matrix = input.matrix;
  if (!changeAnalysis || !matrix || changeAnalysis.riskLevel !== 'high') return [];

  const concerns = extractRiskConcerns(changeAnalysis);
  if (concerns.length === 0) {
    return hasOnlyGenericCoverage(matrix)
      ? [{
        id: 'gap-risk-generic',
        severity: 'blocking',
        title: '专项验证覆盖不足',
        detail: '当前变更为 high 风险，但测试矩阵只有通用回归项，缺少按 diff 风险拆解的专项验证。',
      }]
      : [];
  }

  return concerns
    .filter((concern) => !hasPassedDedicatedCoverage(concern, matrix))
    .map((concern) => ({
      id: `gap-risk-${concern.id}`,
      severity: 'blocking' as const,
      title: '专项验证覆盖不足',
      detail: `高风险关注点「${concern.label}」没有对应的已通过专项测试证据。通用原生测试通过不能单独证明该风险已覆盖。`,
      relatedRisk: concern.label,
    }));
}

function extractRiskConcerns(changeAnalysis: ChangeAnalysis): RiskConcern[] {
  const text = [
    changeAnalysis.summary,
    ...changeAnalysis.riskReasons,
    ...changeAnalysis.impactedApis,
  ].join('\n');

  return CONCERN_CATALOG.filter((concern) => concern.keywords.some((keyword) => keyword.test(text)));
}

function hasPassedDedicatedCoverage(concern: RiskConcern, matrix: TestMatrixItem[]): boolean {
  return matrix.some((item) => {
    if (item.status !== 'passed') return false;
    if (isGenericMatrixItem(item)) return false;
    const text = `${item.id}\n${item.claim}\n${item.method}\n${item.oracle}`.toLowerCase();
    return concern.keywords.some((keyword) => keyword.test(text));
  });
}

function hasOnlyGenericCoverage(matrix: TestMatrixItem[]): boolean {
  return matrix.length === 0 || matrix.every(isGenericMatrixItem);
}

function isGenericMatrixItem(item: TestMatrixItem): boolean {
  const text = `${item.id}\n${item.claim}\n${item.method}`.toLowerCase();
  return item.id === 'G-001'
    || text.includes('项目原生测试')
    || text.includes('native test')
    || text.includes('generic')
    || text.includes('变更文件需要执行');
}

function isLikelyDemoContractMismatch(context: CollectedContext, contract: DeployContract): boolean {
  if (contract.app.name !== 'demo-shop') return false;
  if (context.changedPaths.some((path) => path.startsWith('apps/demo-shop-'))) return false;

  const source = context.source?.url ?? context.rawInput.prUrl ?? '';
  if (!source) return false;
  return !source.includes('diffguard-ai-test-officer');
}

function isPrAttributableFailure(category: string | undefined): boolean {
  return category === 'business' || category === 'test' || category === 'mock' || category === 'observability';
}
