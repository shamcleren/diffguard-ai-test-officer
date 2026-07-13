import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateQualityGate } from './qualityGate.js';
import type { ChangeAnalysis, DeployContract, TestMatrixItem } from '../types.js';
import type { ProjectDetection } from '../detectors/projectDetector.js';
import type { TestPlan } from '../planners/testPlan.js';
import type { ActionResult } from '../executors/actionResult.js';

test('evaluateQualityGate requires confirmation for an unexecuted high-risk browser item', () => {
  const plan: TestPlan = {
    version: 1,
    items: [{
      id: 'BROWSER-001', title: 'browser journey', comparison: 'head-only',
      risk: { level: 'high', reason: 'frontend journey' }, source: 'diff',
      oracle: 'real browser integration must pass', evidence: ['browser-dom'], timeoutMs: 1_000,
      action: { kind: 'browser', baseUrl: 'http://localhost:3000', routeMocks: [], steps: [{ op: 'goto', path: '/' }] },
    }],
    generatedArtifacts: [], gaps: [],
  };
  const result = evaluateQualityGate({ plan, results: [{
    id: 'BROWSER-001', title: 'browser journey', risk: 'high', status: 'not_run', category: 'environment',
    reason: 'Browser environment unavailable', evidence: {},
  } satisfies ActionResult] });
  assert.equal(result.decision, '需要人工确认');
  assert.ok(result.gaps.some((gap) => gap.id.includes('BROWSER-001')));
});

test('generic quality gate does not approve high-risk baseline or unknown failures', () => {
  const plan = {
    version: 1 as const,
    items: [{ id: 'NATIVE-001', title: 'native', comparison: 'head-only' as const, risk: { level: 'high' as const, reason: 'native' }, source: 'diff', oracle: 'exit code', evidence: ['native-exit' as const], timeoutMs: 1_000, action: { kind: 'native' as const, command: { bin: 'node', args: [], cwd: '.', envKeys: [] }, expectedExitCode: 0 } }],
    generatedArtifacts: [], gaps: [],
  };
  const results = [{ id: 'NATIVE-001', title: 'native', risk: 'high' as const, status: 'failed' as const, category: 'baseline' as const, reason: 'baseline failure', evidence: {} }];
  const result = evaluateQualityGate({ plan, results });
  assert.equal(result.decision, '需要人工确认');
  assert.ok(result.gaps.some((gap) => gap.id.includes('NATIVE-001')));
});

test('generic quality gate blocks an empty plan even when the runtime returned no failures', () => {
  const result = evaluateQualityGate({
    plan: { version: 1, items: [], generatedArtifacts: [], gaps: [] },
    results: [],
  });
  assert.equal(result.decision, '需要人工确认');
  assert.ok(result.gaps.some((gap) => gap.id === 'gap-empty-test-plan' && gap.severity === 'blocking'));
});

test('evaluateQualityGate requires confirmation when high-risk concerns only have generic regression coverage', () => {
  const result = evaluateQualityGate({
    matrix: [genericPassedMatrixItem()],
    changeAnalysis: highRiskGatewayAnalysis(),
    projectDetection: {
      primaryRuntime: 'unknown',
      confidence: 0.2,
      components: [],
      notes: [],
    },
    context: {
      diffText: 'diff --git a/src/gateway/aidev_gateway/services.py b/src/gateway/aidev_gateway/services.py\n+ authorization\n+ bkaisec_upstream_enabled',
      changedPaths: ['src/gateway/aidev_gateway/services.py'],
      rawInput: {
        prUrl: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
        contractPath: 'ai-test.yaml',
        mode: 'execute',
        browserMock: 'deny',
        outDir: 'reports',
      },
      source: {
        type: 'gitlab-mr',
        url: 'https://git.woa.com/bkdevtool/bk-aidev/-/merge_requests/505',
        title: 'BKSecAI auth update',
      },
    },
    contract: demoContract(),
  });

  assert.equal(result.decision, '需要人工确认');
  assert.ok(result.gaps.some((gap) => gap.title.includes('专项验证覆盖不足')));
  assert.ok(result.gaps.some((gap) => gap.title.includes('项目识别置信度不足')));
  assert.ok(result.gaps.some((gap) => gap.title.includes('部署契约可能不匹配')));
});

test('evaluateQualityGate preserves PR-attributable high-risk failure as merge blocking', () => {
  const result = evaluateQualityGate({
    matrix: [{ ...genericPassedMatrixItem(), status: 'failed', failureCategory: 'test' }],
    changeAnalysis: highRiskGatewayAnalysis(),
    projectDetection: goodPythonDetection(),
    contract: targetContract(),
  });

  assert.equal(result.decision, '不建议合并');
});

test('evaluateQualityGate allows merge when high-risk concerns have passed dedicated coverage', () => {
  const result = evaluateQualityGate({
    matrix: [
      {
        ...genericPassedMatrixItem(),
        id: 'RISK-AUTH-001',
        source: 'diff',
        claim: 'authorization header 中的 app_code 解析必须保持可信来源约束。',
        method: '运行鉴权 header 专项 pytest，覆盖 authorization/app_code 分支。',
        oracle: '伪造 authorization header 不能绕过鉴权或污染 BKSecAI 标签。',
      },
      {
        ...genericPassedMatrixItem(),
        id: 'RISK-BKAISEC-001',
        source: 'diff',
        claim: 'bkaisec_upstream_enabled 只能在上游安全检测有效时跳过本地内容检查。',
        method: '运行 BKSecAI 内容检查专项 pytest。',
        oracle: '上游未启用或失败时仍执行敏感内容检查。',
      },
      {
        ...genericPassedMatrixItem(),
        id: 'RISK-ERROR-001',
        source: 'diff',
        claim: 'upstream error message 不应泄露内部响应细节。',
        method: '运行错误响应归一化专项 pytest。',
        oracle: '返回给调用方的错误消息不包含敏感内部字段。',
      },
    ],
    changeAnalysis: highRiskGatewayAnalysis(),
    projectDetection: goodPythonDetection(),
    contract: targetContract(),
  });

  assert.equal(result.decision, '建议合并');
  assert.equal(result.gaps.length, 0);
});

function genericPassedMatrixItem(): TestMatrixItem {
  return {
    id: 'G-001',
    source: 'regression',
    claim: '变更文件需要执行项目原生测试或静态检查，确认受影响模块没有回归。',
    risk: 'high',
    layers: ['static'],
    method: '运行项目原生测试。',
    oracle: '项目原生测试命令退出码为 0。',
    evidenceRequired: ['process_log'],
    status: 'passed',
  };
}

function highRiskGatewayAnalysis(): ChangeAnalysis {
  return {
    summary: 'authorization header、BKSecAI 内容检查和 upstream error message 逻辑变化。',
    riskLevel: 'high',
    changedFiles: [],
    impactedApis: ['/openai/v1/chat/completions'],
    impactedPages: [],
    impactedJourneys: [],
    riskReasons: [
      '从 authorization header 解析 app_code 缺乏签名校验，可能导致 app_code 伪造。',
      '当 bkaisec_upstream_enabled 为 True 时跳过内容检查，若上游检测失效则可能输出不当内容。',
      '错误处理逻辑将响应体直接序列化为 JSON 作为错误消息返回，可能泄露内部细节。',
    ],
  };
}

function goodPythonDetection(): ProjectDetection {
  return {
    primaryRuntime: 'python',
    confidence: 0.8,
    components: [{
      id: 'gateway',
      root: 'src/gateway',
      role: 'api',
      runtime: 'python',
      confidence: 0.8,
      evidence: ['changed Python files'],
    }],
    notes: [],
  };
}

function demoContract(): DeployContract {
  return {
    app: { name: 'demo-shop', repoRoot: '.' },
    deploy: { type: 'helm' },
    healthCheck: { url: 'http://localhost:3001/health', timeoutSeconds: 30 },
    entrypoints: { api: { baseUrl: 'http://localhost:3001/api' } },
  };
}

function targetContract(): DeployContract {
  return {
    app: { name: 'bk-aidev', repoRoot: '.' },
    deploy: { type: 'native' },
    healthCheck: { url: 'http://localhost/health', timeoutSeconds: 30 },
    entrypoints: { api: { baseUrl: 'http://localhost/api' } },
  };
}
