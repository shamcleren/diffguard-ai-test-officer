import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as reportGenerator from './reportGenerator.js';

type ReportInput = Parameters<typeof reportGenerator.generateReport>[0];

test('generateHtmlReport renders a self-contained escaped html report', () => {
  const generateHtmlReport = (reportGenerator as typeof reportGenerator & {
    generateHtmlReport?: (input: ReportInput) => string;
  }).generateHtmlReport;

  assert.equal(typeof generateHtmlReport, 'function');

  const html = generateHtmlReport(buildReportInput());
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /需要人工确认/);
  assert.match(html, /M-001/);
  assert.match(html, /reports\/html-test\/evidence-bundle\.json/);
  assert.match(html, /href="evidence-bundle\.json">reports\/html-test\/evidence-bundle\.json/);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert\("x"\)<\/script>/);
});

function buildReportInput(): ReportInput {
  return {
    decision: '需要人工确认',
    context: {
      diffText: 'diff --git a/src/auth.ts b/src/auth.ts\n+ changed auth check',
      changedPaths: ['src/auth.ts'],
      rawInput: {
        diffPath: 'diff.patch',
        contractPath: 'ai-test.yaml',
        mode: 'execute',
        outDir: 'reports/html-test',
      },
      source: {
        type: 'gitlab-mr',
        url: 'https://git.example.com/group/project/-/merge_requests/1',
        title: 'Auth guard update',
      },
    },
    contract: {
      app: { name: 'demo-app', repoRoot: '.' },
      deploy: { type: 'local' },
      healthCheck: { url: 'http://localhost:3000/health', timeoutSeconds: 30 },
      entrypoints: { api: { baseUrl: 'http://localhost:3000/api' } },
    },
    changeAnalysis: {
      summary: '修复 <script>alert("x")</script>',
      riskLevel: 'high',
      changedFiles: [
        {
          path: 'src/auth.ts',
          changeType: 'modified',
          role: 'backend',
          risk: 'high',
          reason: '鉴权条件变化 <unsafe>',
        },
      ],
      impactedApis: ['POST /api/login'],
      impactedPages: ['/login'],
      impactedJourneys: ['登录路径'],
      riskReasons: ['鉴权条件变化 <unsafe>'],
    },
    matrix: [
      {
        id: 'M-001',
        source: 'diff',
        claim: '鉴权失败时拒绝请求',
        risk: 'high',
        layers: ['api', 'static'],
        method: '运行项目原生测试',
        oracle: '请求返回 401',
        evidenceRequired: ['process_log'],
        status: 'passed',
        runtimeEvidence: {
          processes: [
            {
              command: 'npm test',
              exitCode: 0,
              stdoutTail: 'ok',
              stage: 'test',
            },
          ],
        },
      },
    ],
    evidence: {
      testRunId: 'run-html-test',
      createdAt: '2026-07-08T00:00:00.000Z',
      changeSummary: '修复 <script>alert("x")</script>',
      matrix: [],
      evidence: [
        {
          caseId: 'M-001',
          status: 'passed',
          artifacts: {
            processes: [
              {
                command: 'npm test',
                exitCode: 0,
                stdoutTail: 'ok',
                stage: 'test',
              },
            ],
          },
          notes: ['M-001 completed with status=passed'],
        },
      ],
      failureAnalysis: [],
    },
  };
}
