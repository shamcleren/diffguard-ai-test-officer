import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { planTestMatrixWithLlm } from './testMatrixPlanner.js';
import type { DeployContract } from '../types.js';
import type { JsonLlmClient } from '../llm/types.js';

test('planTestMatrixWithLlm keeps deterministic matrix and appends validated LLM candidates', async () => {
  const llm: JsonLlmClient = {
    enabled: true,
    async generateJson(input) {
      return input.schema.parse({
        items: [{
          id: 'LLM-001',
          source: 'requirement',
          claim: '报警规则变更需要覆盖查询 API 回归。',
          risk: 'medium',
          layers: ['api'],
          method: '调用受影响查询接口并校验响应结构。',
          oracle: '响应状态为 200 且关键字段存在。',
          evidenceRequired: ['api_response'],
        }],
      }) as z.infer<typeof input.schema>;
    },
  };

  const matrix = await planTestMatrixWithLlm({
    context: {
      diffText: 'diff --git a/apps/demo-shop-backend/src/coupon.ts b/apps/demo-shop-backend/src/coupon.ts\n+ coupon',
      requirementText: 'coupon requirement',
      changedPaths: ['apps/demo-shop-backend/src/coupon.ts'],
      rawInput: { diffPath: 'diff', contractPath: 'ai-test.yaml', mode: 'dry-run', browserMock: 'deny', outDir: 'reports' },
    },
    contract: minimalContract(),
    changeAnalysis: {
      summary: 'coupon change',
      riskLevel: 'high',
      changedFiles: [],
      impactedApis: ['POST /api/orders/preview'],
      impactedPages: [],
      impactedJourneys: [],
      riskReasons: ['coupon'],
    },
    mockPlan: [],
    llm,
  });

  assert.ok(matrix.some((item) => item.id === 'M-001'));
  assert.ok(matrix.some((item) => item.id === 'LLM-001'));
  assert.equal(matrix.find((item) => item.id === 'LLM-001')?.status, 'not_run');
});

test('planTestMatrixWithLlm accepts executable native commands planned by LLM', async () => {
  const llm: JsonLlmClient = {
    enabled: true,
    async generateJson(input) {
      return input.schema.parse({
        items: [{
          id: 'LLM-GW-001',
          source: 'diff',
          claim: 'BKSecAI gateway changes require focused gateway service tests.',
          risk: 'high',
          layers: ['static'],
          method: 'Run focused pytest tests in the changed gateway module.',
          oracle: 'pytest exits 0 on both base and head.',
          evidenceRequired: ['process_log'],
          commands: ['uv run pytest tests/test_services.py tests/test_gateway_server_utils.py'],
          workdir: 'src/gateway',
          env: {
            MYSQL_HOST: 'host.docker.internal',
            MYSQL_PORT: '3307',
          },
        }],
      }) as z.infer<typeof input.schema>;
    },
  };

  const matrix = await planTestMatrixWithLlm({
    context: {
      diffText: 'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py\n+ bkaisec',
      changedPaths: ['src/gateway/aidev_gateway/services.py', 'src/gateway/tests/test_services.py'],
      rawInput: { prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', contractPath: 'ai-test.yaml', mode: 'dry-run', browserMock: 'deny', outDir: 'reports' },
      source: { type: 'gitlab-mr', url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', title: 'BKSecAI' },
    },
    contract: minimalContract(),
    changeAnalysis: {
      summary: 'gateway change',
      riskLevel: 'high',
      changedFiles: [],
      impactedApis: [],
      impactedPages: [],
      impactedJourneys: [],
      riskReasons: ['gateway routing'],
    },
    mockPlan: [],
    llm,
  });

  const item = matrix.find((entry) => entry.id === 'LLM-GW-001');
  assert.deepEqual(item?.commands, ['uv run pytest tests/test_services.py tests/test_gateway_server_utils.py']);
  assert.equal(item?.workdir, 'src/gateway');
  assert.deepEqual(item?.env, { MYSQL_HOST: 'host.docker.internal', MYSQL_PORT: '3307' });
});

test('planTestMatrixWithLlm fills conservative defaults for partial LLM candidates', async () => {
  const llm: JsonLlmClient = {
    enabled: true,
    async generateJson(input) {
      return input.schema.parse({
        items: [{
          id: 'LLM-PARTIAL-001',
          claim: 'Gateway auth headers should remain normalized.',
          layers: ['static'],
          evidenceRequired: ['process_log'],
        }],
      }) as z.infer<typeof input.schema>;
    },
  };

  const matrix = await planTestMatrixWithLlm({
    context: {
      diffText: 'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py\n+ auth',
      changedPaths: ['src/gateway/aidev_gateway/services.py'],
      rawInput: { prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', contractPath: 'ai-test.yaml', mode: 'dry-run', browserMock: 'deny', outDir: 'reports' },
      source: { type: 'gitlab-mr', url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', title: 'BKSecAI' },
    },
    contract: minimalContract(),
    changeAnalysis: {
      summary: 'gateway auth change',
      riskLevel: 'high',
      changedFiles: [],
      impactedApis: [],
      impactedPages: [],
      impactedJourneys: [],
      riskReasons: ['auth'],
    },
    mockPlan: [],
    llm,
  });

  const item = matrix.find((entry) => entry.id === 'LLM-PARTIAL-001');
  assert.equal(item?.source, 'diff');
  assert.equal(item?.risk, 'medium');
  assert.equal(item?.method, '根据 diff 和项目契约执行对应的自动化验证。');
  assert.equal(item?.oracle, '相关自动化验证通过，且关键行为符合变更预期。');
});

test('planTestMatrixWithLlm uses generic static checks for non-demo pull requests', async () => {
  const matrix = await planTestMatrixWithLlm({
    context: {
      diffText: 'diff --git a/pkg/query/service.go b/pkg/query/service.go\n+ improve alert query condition',
      changedPaths: ['pkg/query/service.go'],
      rawInput: { prUrl: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1', contractPath: 'ai-test.yaml', mode: 'dry-run', browserMock: 'deny', outDir: 'reports' },
      source: { type: 'github-pr', url: 'https://github.com/TencentBlueKing/bkmonitor-datalink/pull/1', title: 'Improve query' },
    },
    contract: minimalContract(),
    changeAnalysis: {
      summary: 'generic PR',
      riskLevel: 'medium',
      changedFiles: [],
      impactedApis: [],
      impactedPages: [],
      impactedJourneys: [],
      riskReasons: [],
    },
    mockPlan: [],
  });

  assert.deepEqual(matrix.map((item) => item.id), ['G-001']);
  assert.equal(matrix[0]?.layers[0], 'static');
  assert.equal(matrix[0]?.status, 'not_run');
});

test('planTestMatrixWithLlm adds risk-specific fallback items for high-risk gateway diffs', async () => {
  const matrix = await planTestMatrixWithLlm({
    context: {
      diffText: [
        'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py',
        '+ authorization = request.headers.get("authorization")',
        '+ bkaisec_upstream_enabled = True',
        '+ X-Bkaisec-label-AppCode',
        'diff --git a/src/gateway/aidev_gateway/utils.py b/src/gateway/aidev_gateway/utils.py',
        '+ get_requests_error_message(response)',
      ].join('\n'),
      changedPaths: [
        'src/gateway/aidev_gateway/services.py',
        'src/gateway/aidev_gateway/utils.py',
      ],
      rawInput: { prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
      source: { type: 'gitlab-mr', url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', title: 'BKSecAI' },
    },
    contract: minimalContract(),
    changeAnalysis: {
      summary: 'authorization header、BKSecAI 内容检查和错误消息处理变化',
      riskLevel: 'high',
      changedFiles: [],
      impactedApis: ['/openai/v1/chat/completions'],
      impactedPages: [],
      impactedJourneys: [],
      riskReasons: [
        '从 authorization header 解析 app_code 缺乏签名校验。',
        'bkaisec_upstream_enabled 可能跳过内容检查。',
        '错误消息可能泄露上游响应细节。',
      ],
    },
    mockPlan: [],
  });

  assert.ok(matrix.some((item) => item.id === 'RISK-AUTH-001'));
  assert.ok(matrix.some((item) => item.id === 'RISK-BKAISEC-001'));
  assert.ok(matrix.some((item) => item.id === 'RISK-ERROR-001'));
  assert.ok(matrix.every((item) => item.status === 'not_run'));
});

test('planTestMatrixWithLlm keeps fallback matrix when required LLM returns invalid planning JSON', async () => {
  const llm: JsonLlmClient = {
    enabled: true,
    required: true,
    async generateJson() {
      throw new Error('LLM response for test-matrix-planning was not valid schema JSON');
    },
  };

  const matrix = await planTestMatrixWithLlm({
    context: {
      diffText: 'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py\n+ authorization\n+ bkaisec_upstream_enabled',
      changedPaths: ['src/gateway/aidev_gateway/services.py'],
      rawInput: { prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', contractPath: 'ai-test.yaml', mode: 'execute', browserMock: 'deny', outDir: 'reports' },
      source: { type: 'gitlab-mr', url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505', title: 'BKSecAI' },
    },
    contract: minimalContract(),
    changeAnalysis: {
      summary: 'authorization header 与 BKSecAI 逻辑变化',
      riskLevel: 'high',
      changedFiles: [],
      impactedApis: ['/openai/v1/chat/completions'],
      impactedPages: [],
      impactedJourneys: [],
      riskReasons: ['authorization header 变化', 'BKSecAI 内容检查变化'],
    },
    mockPlan: [],
    llm,
  });

  assert.ok(matrix.some((item) => item.id === 'G-001'));
  assert.ok(matrix.some((item) => item.id === 'RISK-AUTH-001'));
  assert.ok(matrix.some((item) => item.id === 'RISK-BKAISEC-001'));
});

function minimalContract(): DeployContract {
  return {
    app: { name: 'demo', repoRoot: '.' },
    deploy: { type: 'docker-compose' },
    healthCheck: { url: 'http://localhost:3001/health', timeoutSeconds: 30 },
    entrypoints: { api: { baseUrl: 'http://localhost:3001/api' } },
  };
}
