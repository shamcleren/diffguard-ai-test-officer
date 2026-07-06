import type { FailureAnalysisItem, TestMatrixItem } from '../types.js';
import type { JsonLlmClient } from '../llm/types.js';
import { safeGenerateJson } from '../llm/safeGenerate.js';
import { z } from 'zod';

const LLM_FAILURE_ANALYSIS_SCHEMA = z.object({
  items: z.array(z.object({
    caseId: z.string().min(1),
    category: z.enum(['business', 'environment', 'test', 'mock', 'observability', 'baseline', 'unknown']),
    conclusion: z.string().min(1),
    evidence: z.array(z.string()).default([]),
    suspectedFiles: z.array(z.string()).default([]),
    suggestedFixes: z.array(z.string()).default([]),
  })).default([]),
});

export async function analyzeFailures(matrix: TestMatrixItem[], llm?: JsonLlmClient): Promise<FailureAnalysisItem[]> {
  const baseline = matrix
    .filter((item) => item.status === 'failed')
    .map((item) => analyzeFailure(item));
  if (baseline.length === 0) return baseline;

  const llmResult = await safeGenerateJson(llm, {
    task: 'failure-analysis',
    systemPrompt: '你是 DiffGuard 的 Failure Analyzer。基于失败矩阵和运行证据输出结构化归因，不要编造未出现的文件。',
    userPrompt: JSON.stringify({
      failedItems: matrix.filter((item) => item.status === 'failed'),
      baseline,
    }),
    schema: LLM_FAILURE_ANALYSIS_SCHEMA,
    maxTokens: 3000,
  });

  if (!llmResult?.items.length) return baseline;

  const byCaseId = new Map(baseline.map((item) => [item.caseId, item]));
  for (const item of llmResult.items) {
    const current = byCaseId.get(item.caseId);
    byCaseId.set(item.caseId, current ? mergeFailureAnalysis(current, item) : item);
  }

  return Array.from(byCaseId.values());
}

function analyzeFailure(item: TestMatrixItem): FailureAnalysisItem {
  if (item.id === 'M-001') {
    return {
      caseId: item.id,
      category: item.failureCategory ?? 'business',
      conclusion: 'VIP 优惠券叠加计算与需求 Oracle 不一致。',
      evidence: [
        item.failureReason ?? 'finalPrice 与预期不一致。',
        'API 证据见 evidence-bundle.json 中的 M-001 apiCalls。',
      ],
      suspectedFiles: ['apps/demo-shop-backend/src/coupon.ts'],
      suggestedFixes: [
        '将 calculateFinalPrice 调整为先计算 couponDiscount，再基于扣减后的金额应用会员折扣。',
        '增加金额计算单元测试，覆盖 VIP、普通用户、未满门槛和金额下限。',
      ],
    };
  }

  if (item.id === 'M-002') {
    return {
      caseId: item.id,
      category: item.failureCategory ?? 'business',
      conclusion: '浏览器结算链路未满足需求 Oracle。',
      evidence: [
        item.failureReason ?? 'Playwright 断言失败。',
        '前端证据见 test-results/**/trace.zip、screenshot 和 playwright-report。',
      ],
      suspectedFiles: ['apps/demo-shop-frontend/src/pages/Checkout.tsx', 'apps/demo-shop-backend/src/coupon.ts'],
      suggestedFixes: [
        '前端结算页只展示 /api/orders/preview 的返回金额，不重复实现价格公式。',
        '如果页面金额来自后端，则优先修复后端优惠叠加顺序。',
      ],
    };
  }

  if (item.id === 'M-005') {
    return {
      caseId: item.id,
      category: item.failureCategory ?? 'mock',
      conclusion: '支付 mock 校验失败，订单金额向外部依赖透传存在风险或 mock 环境不可用。',
      evidence: [item.failureReason ?? 'WireMock request journal 校验失败。'],
      suspectedFiles: ['apps/demo-shop-backend/src/paymentClient.ts', 'mocks/payment/mappings/authorize-success.json'],
      suggestedFixes: [
        '确认 WireMock 已启动并开启 request journal。',
        '确认 /api/orders 创建订单时传给 payment-service 的 amount 等于订单 finalPrice。',
      ],
    };
  }

  return {
    caseId: item.id,
    category: item.failureCategory ?? 'unknown',
    conclusion: item.failureReason ?? '测试矩阵项失败。',
    evidence: [item.failureReason ?? '未提供失败原因。'],
    suspectedFiles: [],
    suggestedFixes: [item.fixSuggestion ?? '根据 evidence-bundle.json 中的运行证据进一步排查。'],
  };
}

function mergeFailureAnalysis(left: FailureAnalysisItem, right: FailureAnalysisItem): FailureAnalysisItem {
  return {
    caseId: left.caseId,
    category: right.category ?? left.category,
    conclusion: right.conclusion || left.conclusion,
    evidence: union(left.evidence, right.evidence),
    suspectedFiles: union(left.suspectedFiles, right.suspectedFiles),
    suggestedFixes: union(left.suggestedFixes, right.suggestedFixes),
  };
}

function union(left: string[], right: string[]): string[] {
  return Array.from(new Set([...left, ...right].filter(Boolean)));
}
