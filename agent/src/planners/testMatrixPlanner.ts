import type { ChangeAnalysis, DeployContract, TestMatrixItem } from '../types.js';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { MockPlanItem } from './mockDependencyPlanner.js';
import type { JsonLlmClient } from '../llm/types.js';
import { safeGenerateJson } from '../llm/safeGenerate.js';
import { z } from 'zod';

export interface TestMatrixInput {
  context: CollectedContext;
  contract: DeployContract;
  changeAnalysis: ChangeAnalysis;
  mockPlan: MockPlanItem[];
  llm?: JsonLlmClient;
}

const LLM_TEST_MATRIX_SCHEMA = z.object({
  items: z.array(z.object({
    id: z.string().min(1),
    source: z.enum(['diff', 'requirement', 'regression', 'observability']).default('diff'),
    claim: z.string().min(1),
    risk: z.enum(['low', 'medium', 'high']).default('medium'),
    layers: z.array(z.enum(['api', 'browser', 'database', 'mock', 'observability', 'static'])).min(1),
    method: z.string().min(1).default('根据 diff 和项目契约执行对应的自动化验证。'),
    oracle: z.string().min(1).default('相关自动化验证通过，且关键行为符合变更预期。'),
    evidenceRequired: z.array(z.string()).default([]),
    commands: z.array(z.string().min(1)).optional(),
    workdir: z.string().min(1).optional(),
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).optional(),
  })).default([]),
});

export async function planTestMatrix(input: TestMatrixInput): Promise<TestMatrixItem[]> {
  return planTestMatrixWithLlm(input);
}

export async function planTestMatrixWithLlm(input: TestMatrixInput): Promise<TestMatrixItem[]> {
  const baseline = planTestMatrixByRules(input);
  const llmResult = await safeGenerateJson(input.llm, {
    task: 'test-matrix-planning',
    systemPrompt: '你是 DiffGuard 的 Test Matrix Planner。只输出当前 executor 可解释的结构化测试矩阵候选项。即使仓库没有显式 e2e 或 Playwright 脚本，也要基于 diff 规划应验证的 API/browser/mock/observability/static 场景；static 项可以提供 commands/workdir/env 交给项目原生执行器在隔离沙箱中运行。',
    userPrompt: JSON.stringify({
      source: input.context.source,
      changedPaths: input.context.changedPaths,
      requirementText: clip(input.context.requirementText, 6000),
      diffText: clip(input.context.diffText, 12000),
      changeAnalysis: input.changeAnalysis,
      contract: {
        app: input.contract.app,
        entrypoints: input.contract.entrypoints,
        dependencies: input.contract.dependencies,
        observability: input.contract.observability,
      },
      existingMatrix: baseline.map((item) => ({ id: item.id, claim: item.claim, layers: item.layers })),
      instruction: '补充 baseline 未覆盖的高价值测试项。不要重复已有矩阵项。',
    }),
    schema: LLM_TEST_MATRIX_SCHEMA,
    maxTokens: 3000,
  });

  if (!llmResult?.items.length) return baseline;

  const merged = [...baseline];
  const seen = new Set(merged.map((item) => item.id));
  for (const item of llmResult.items.slice(0, 8)) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push({ ...item, status: 'not_run' });
  }

  return merged;
}

function planTestMatrixByRules(input: TestMatrixInput): TestMatrixItem[] {
  const matrix: TestMatrixItem[] = [];
  const text = `${input.context.diffText}\n${input.context.requirementText ?? ''}`.toLowerCase();
  const isDemoShopContext = text.includes('coupon')
    || text.includes('优惠券')
    || input.context.changedPaths.some((path) => path.startsWith('apps/demo-shop-'));

  if (!isDemoShopContext) {
    matrix.push({
      id: 'G-001',
      source: input.context.source?.type === 'github-pr' ? 'diff' : 'regression',
      claim: '变更文件需要执行项目原生测试或静态检查，确认受影响模块没有回归。',
      risk: input.changeAnalysis.riskLevel,
      layers: ['static'],
      method: `基于变更文件 ${input.context.changedPaths.slice(0, 5).join(', ') || 'unknown'} 选择项目原生测试命令，例如 go test、pytest、npm test 或 CI 中的等价检查。`,
      oracle: '项目原生测试命令退出码为 0，且关键变更模块无失败用例。',
      evidenceRequired: ['process_log'],
      status: 'not_run',
    });

    return matrix;
  }

  if (text.includes('coupon') || text.includes('优惠券')) {
    matrix.push({
      id: 'M-001',
      source: input.context.requirementText ? 'requirement' : 'diff',
      claim: 'VIP 用户可在满 100 减 20 后叠加 95 折，100 元订单最终金额应为 76.00。',
      risk: 'high',
      layers: ['api', 'observability'],
      method: '调用 POST /api/orders/preview，传入 VIP 用户、100 元商品和 FULL100_MINUS20 优惠码。',
      oracle: 'finalPrice === 76.00，且 trace/log 中可看到正确计算链路。',
      evidenceRequired: ['api_response', 'service_log', 'trace_id'],
      status: 'not_run',
    });

    matrix.push({
      id: 'M-002',
      source: 'diff',
      claim: '结算页展示金额应与订单预览 API 返回金额一致。',
      risk: 'high',
      layers: ['browser', 'api'],
      method: 'Playwright 打开 /checkout，输入优惠码，读取页面最终金额并对比 API response。',
      oracle: '页面 final price 与 API finalPrice 完全一致。',
      evidenceRequired: ['screenshot', 'playwright_trace', 'api_response'],
      status: 'not_run',
    });

    matrix.push({
      id: 'M-003',
      source: 'requirement',
      claim: '优惠后金额不能小于 0。',
      risk: 'medium',
      layers: ['api'],
      method: '构造低金额订单和优惠券，验证后端进行金额下限保护。',
      oracle: 'finalPrice >= 0。',
      evidenceRequired: ['api_response'],
      status: 'not_run',
    });
  }

  matrix.push({
    id: 'M-004',
    source: 'regression',
    claim: '不使用优惠券时，普通订单创建流程仍然正常。',
    risk: 'medium',
    layers: ['api', 'browser'],
    method: '执行普通用户下单主路径，确认订单可创建。',
    oracle: '订单创建成功，状态为 CREATED 或 PAID。',
    evidenceRequired: ['api_response', 'screenshot'],
    status: 'not_run',
  });

  if (input.mockPlan.length > 0) {
    matrix.push({
      id: 'M-005',
      source: 'regression',
      claim: '订单支付授权请求应调用 payment-service mock，并透传正确金额。',
      risk: 'high',
      layers: ['mock', 'api'],
      method: '创建订单后查询 WireMock request journal。',
      oracle: 'payment-service 收到 POST /payments/authorize，amount 与订单 finalPrice 一致。',
      evidenceRequired: ['mock_request_log', 'api_response'],
      status: 'not_run',
    });
  }

  if (input.contract.observability?.enabled) {
    matrix.push({
      id: 'M-006',
      source: 'observability',
      claim: '每个测试请求应携带 x-ai-test-run-id，日志和 trace 可与测试矩阵项关联。',
      risk: 'medium',
      layers: ['observability'],
      method: '检查 API 请求 header、服务日志和可选 OTel trace。',
      oracle: '日志或 trace 中可检索到 testRunId 和关键业务字段。',
      evidenceRequired: ['service_log', 'trace_id'],
      status: 'not_run',
    });
  }

  return matrix;
}

function clip(value: string | undefined, maxLength: number): string | undefined {
  if (!value || value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}\n...[truncated]`;
}
