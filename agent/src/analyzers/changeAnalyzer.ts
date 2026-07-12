import type { ChangeAnalysis, ChangeFile, RiskLevel } from '../types.js';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { JsonLlmClient } from '../llm/types.js';
import { safeGenerateJson } from '../llm/safeGenerate.js';
import { z } from 'zod';

const HIGH_RISK_KEYWORDS = ['price', 'amount', 'coupon', 'discount', 'payment', 'order', 'auth', 'authorization', 'permission', 'delete', 'bkaisec', 'sensitive'];
const LLM_CHANGE_ANALYSIS_SCHEMA = z.object({
  summary: z.string().min(1),
  riskLevel: z.enum(['low', 'medium', 'high']),
  impactedApis: z.array(z.string()).default([]),
  impactedPages: z.array(z.string()).default([]),
  impactedJourneys: z.array(z.string()).default([]),
  riskReasons: z.array(z.string()).default([]),
});

export async function analyzeChange(context: CollectedContext, llm?: JsonLlmClient): Promise<ChangeAnalysis> {
  const baseline = analyzeChangeByRules(context);
  const llmResult = await safeGenerateJson(llm, {
    task: 'change-analysis',
    systemPrompt: '你是 DiffGuard 的 Change Analyzer。基于 PR diff、需求和文件路径输出结构化风险分析，不要编造不存在的接口。',
    userPrompt: JSON.stringify({
      changedPaths: context.changedPaths,
      requirementText: clip(context.requirementText, 6000),
      diffText: clip(context.diffText, 12000),
      baseline,
      outputContract: 'summary, riskLevel, impactedApis, impactedPages, impactedJourneys, riskReasons',
    }),
    schema: LLM_CHANGE_ANALYSIS_SCHEMA,
  });

  if (!llmResult) return baseline;

  return {
    ...baseline,
    summary: llmResult.summary || baseline.summary,
    riskLevel: maxRisk(baseline.riskLevel, llmResult.riskLevel),
    impactedApis: union(baseline.impactedApis, llmResult.impactedApis),
    impactedPages: union(baseline.impactedPages, llmResult.impactedPages),
    impactedJourneys: union(baseline.impactedJourneys, llmResult.impactedJourneys),
    riskReasons: union(baseline.riskReasons, llmResult.riskReasons),
  };
}

function analyzeChangeByRules(context: CollectedContext): ChangeAnalysis {
  const changedFiles = context.changedPaths.map(toChangeFile);
  const fullText = `${context.diffText}\n${context.requirementText ?? ''}`.toLowerCase();
  const highRiskHits = HIGH_RISK_KEYWORDS.filter((keyword) => fullText.includes(keyword));
  const highRiskHit = highRiskHits.length > 0;
  const hasFrontend = changedFiles.some((file) => file.role === 'frontend');
  const hasBackend = changedFiles.some((file) => file.role === 'backend');

  const impactedApis = new Set<string>();
  const impactedPages = new Set<string>();
  const impactedJourneys = new Set<string>();
  const riskReasons: string[] = [];

  if (fullText.includes('coupon') || fullText.includes('优惠券')) {
    impactedApis.add('POST /api/orders/preview');
    impactedApis.add('POST /api/orders');
    impactedPages.add('/checkout');
    impactedJourneys.add('checkout with coupon');
    riskReasons.push('涉及优惠券金额计算，属于核心业务规则变更。');
  }

  if (fullText.includes('vip') || fullText.includes('会员')) {
    impactedJourneys.add('VIP checkout');
    riskReasons.push('涉及会员折扣叠加，可能影响不同用户分层价格。');
  }

  if (fullText.includes('payment') || fullText.includes('支付')) {
    impactedJourneys.add('payment authorization');
    riskReasons.push('涉及支付链路或支付依赖调用。');
  }

  if (/chat[_ -]?completion|chat\/completions|\/v1\/chat\/completions/.test(fullText)) {
    impactedApis.add('/openai/v1/chat/completions');
    impactedApis.add('/v1/chat/completions');
  }

  if (/embedding|embeddings/.test(fullText)) {
    impactedApis.add('/openai/v1/embeddings');
    impactedApis.add('/v1/embeddings');
  }

  if (/authorization|app[_-]?code|bk_app_code/.test(fullText)) {
    riskReasons.push('涉及 authorization/app_code 鉴权语义，可能影响调用方身份、标签透传或下游鉴权。');
  }

  if (/bkaisec|sensitive|content[_ -]?check|内容检查|敏感/.test(fullText)) {
    riskReasons.push('涉及 BKSecAI 或敏感内容检测逻辑，可能导致内容安全检查缺失或绕过。');
  }

  if (/get_requests_error_message|error message|upstream error|错误消息|响应体/.test(fullText)) {
    riskReasons.push('涉及上游错误消息归一化，可能泄露内部响应细节或改变调用方错误处理。');
  }

  const recallSignals = ['recall_channels', 'dense', 'bm25', 'rrf'].filter((signal) => fullText.includes(signal));
  if (recallSignals.length >= 2 && (recallSignals.includes('recall_channels') || recallSignals.includes('rrf'))) {
    impactedJourneys.add('configure recall channels');
    riskReasons.push(`涉及召回通道组合与融合语义（${recallSignals.join(', ')}），需要验证选择状态、请求映射和结果展示一致性。`);
  }

  if (hasFrontend && hasBackend) {
    riskReasons.push('同时影响前端展示与后端计算，需要做跨层一致性验证。');
  }

  if (highRiskHits.length > 0 && riskReasons.length === 0) {
    riskReasons.push(`命中高风险关键词：${highRiskHits.join(', ')}。`);
  }

  const riskLevel: RiskLevel = highRiskHit || recallSignals.length >= 2 || (hasFrontend && hasBackend) ? 'high' : 'medium';

  return {
    summary: buildSummary({ changedFiles, riskLevel, riskReasons, impactedApis: Array.from(impactedApis), impactedPages: Array.from(impactedPages) }),
    riskLevel,
    changedFiles,
    impactedApis: Array.from(impactedApis),
    impactedPages: Array.from(impactedPages),
    impactedJourneys: Array.from(impactedJourneys),
    riskReasons,
  };
}

function buildSummary(input: {
  changedFiles: ChangeFile[];
  riskLevel: RiskLevel;
  riskReasons: string[];
  impactedApis: string[];
  impactedPages: string[];
}): string {
  const paths = input.changedFiles.map((file) => file.path).slice(0, 5).join(', ') || '暂未识别文件';
  const hasCouponFlow = input.riskReasons.some((reason) => reason.includes('优惠券'));
  if (hasCouponFlow) {
    return '本次变更疑似涉及优惠券、订单金额计算与结算页展示，需要覆盖 API、浏览器、Mock 和观测证据。';
  }

  if (input.riskReasons.length > 0) {
    return `本次变更影响 ${paths}，风险等级为 ${input.riskLevel}；需要重点验证：${input.riskReasons.join('；')}`;
  }

  const scope = [
    input.impactedApis.length ? `接口 ${input.impactedApis.join(', ')}` : undefined,
    input.impactedPages.length ? `页面 ${input.impactedPages.join(', ')}` : undefined,
  ].filter(Boolean).join('，');

  return `本次变更影响 ${paths}，未命中内置高风险业务关键词${scope ? `，已识别影响范围：${scope}` : ''}。`;
}

function toChangeFile(path: string): ChangeFile {
  const lower = path.toLowerCase();
  const role = lower.includes('frontend') || lower.endsWith('.tsx') || lower.endsWith('.vue') ? 'frontend'
    : lower.includes('backend') || lower.includes('service') || lower.includes('controller') || lower.endsWith('.go') ? 'backend'
    : lower.includes('test') || lower.includes('spec') ? 'test'
    : lower.includes('deploy') || lower.includes('chart') || lower.endsWith('.yaml') ? 'deploy'
    : lower.includes('config') || lower.endsWith('.json') ? 'config'
    : 'unknown';

  const risk = HIGH_RISK_KEYWORDS.some((keyword) => lower.includes(keyword)) ? 'high'
    : role === 'frontend' || role === 'backend' ? 'medium'
    : 'low';

  return {
    path,
    changeType: 'modified',
    role,
    risk,
    reason: risk === 'high' ? '文件路径命中金额、订单、优惠、支付等高风险关键词。' : `根据路径识别为 ${role} 变更。`,
  };
}

function maxRisk(left: RiskLevel, right: RiskLevel): RiskLevel {
  const order: RiskLevel[] = ['low', 'medium', 'high'];
  return order.indexOf(right) > order.indexOf(left) ? right : left;
}

function union(left: string[], right: string[]): string[] {
  return Array.from(new Set([...left, ...right].filter(Boolean)));
}

function clip(value: string | undefined, maxLength: number): string | undefined {
  if (!value || value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}\n...[truncated]`;
}
