import type { CollectedContext } from '../../collectors/contextCollector.js';
import type { RepositoryScan } from '../../scanners/repositoryScanner.js';
import type { ChangeAnalysis } from '../../types.js';
import type { TestPlan, TestPlanItem } from '../testPlan.js';

const CHANGED_PATHS = [
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue',
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/channel-selector.vue',
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/rrf-weight.vue',
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/result-summary.vue',
  'src/frontend/website/lib/client/src/api/knowledge.ts',
  'src/frontend/website/lib/client/src/types/knowledge.ts',
  'src/frontend/website/lib/client/src/store/knowledge.ts',
  'src/frontend/website/lib/client/src/views/knowledge/detail.vue',
  'src/frontend/website/lib/client/src/views/knowledge/create.vue',
  'src/frontend/website/lib/client/src/locales/zh-cn/knowledge.ts',
  'src/frontend/website/lib/client/src/locales/en/knowledge.ts',
  'src/frontend/website/lib/client/src/utils/knowledge.ts',
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/index.test.ts',
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/channel-selector.test.ts',
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/rrf-weight.test.ts',
  'src/frontend/website/lib/client/src/api/knowledge.test.ts',
  'src/frontend/website/lib/client/src/types/index.ts',
  'src/frontend/website/package.json',
] as const;

export const PR_1684_CONTEXT: CollectedContext = {
  diffText: [
    'diff --git a/src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue b/src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue',
    '+const recall_channels = ref(["dense", "bm25"]);',
    '+const query_function = computed(() => recall_channels.value);',
    '+const rrfWeights = reactive({ dense: 50, bm25: 50 });',
    'diff --git a/src/frontend/website/lib/client/src/types/knowledge.ts b/src/frontend/website/lib/client/src/types/knowledge.ts',
    '+export type RecallChannel = "dense" | "bm25";',
  ].join('\n'),
  requirementText: 'Allow knowledge search recall channel selection while preserving request compatibility and clear result summaries.',
  changedPaths: [...CHANGED_PATHS],
  rawInput: {
    prUrl: 'https://github.com/TencentBlueKing/bk-aidev/pull/1684',
    contractPath: 'auto', mode: 'execute', browserMock: 'allow', outDir: 'reports/pr-1684',
  },
  source: {
    type: 'github-pr',
    url: 'https://github.com/TencentBlueKing/bk-aidev/pull/1684',
    title: 'feat: support configurable recall channels',
    cloneUrl: 'https://github.com/TencentBlueKing/bk-aidev.git',
    prNumber: 1684,
    baseRef: 'master', baseSha: 'fixture-base-sha',
    headRef: 'feature/recall-channels', headSha: 'fixture-head-sha',
  },
};

export const PR_1684_SCAN: RepositoryScan = {
  rootDir: '/fixture/bk-aidev', packageManager: 'npm',
  components: [{
    id: '@bk-aidev/website', root: 'src/frontend/website', role: 'web', runtime: 'node >= 22', framework: 'vue',
  }],
  commands: [
    {
      name: 'lint', bin: 'eslint', args: ['--ext', '.ts,.vue', 'lib/client/src'], cwd: 'src/frontend/website',
      source: 'src/frontend/website/package.json#scripts.lint',
    },
    {
      name: 'typecheck', bin: 'tsc', args: ['--noEmit', '--project', 'tsconfig.json'], cwd: 'src/frontend/website',
      source: 'src/frontend/website/package.json#scripts.typecheck',
    },
    {
      name: 'unit', bin: 'vitest', args: ['run'], cwd: 'src/frontend/website',
      source: 'src/frontend/website/package.json#scripts.test',
    },
    {
      name: 'build', bin: 'npm', args: ['run', 'build:client'], cwd: 'src/frontend/website',
      source: 'src/frontend/website/package.json#scripts.build',
    },
  ],
  entrypoints: {}, relevantFiles: ['src/frontend/website/package.json', ...CHANGED_PATHS.slice(0, 10)],
  gaps: [{ code: 'web-entrypoint-unknown', detail: 'Fixture runtime must resolve the web entrypoint from checkout evidence.' }],
};

export const PR_1684_ANALYSIS: ChangeAnalysis = {
  summary: 'Frontend knowledge-search settings add dense and BM25 recall-channel selection with RRF weighting.',
  riskLevel: 'high',
  changedFiles: CHANGED_PATHS.map((path) => ({
    path, changeType: 'modified' as const,
    role: path.endsWith('.test.ts') ? 'test' as const : path.endsWith('.json') ? 'config' as const : 'frontend' as const,
    risk: /search-setting|knowledge\.ts|types/.test(path) ? 'high' as const : 'medium' as const,
    reason: 'Recall-channel UI, request, or type behavior changed.',
  })),
  impactedApis: [], impactedPages: [], impactedJourneys: ['configure knowledge recall channels'],
  riskReasons: ['recall_channels, dense, bm25, and RRF semantics span UI state, request payload, and displayed summary.'],
};

function browserRiskItem(id: string, title: string, oracle: string, steps: Extract<TestPlanItem['action'], { kind: 'browser' }>['steps']): TestPlanItem {
  return {
    id, title, comparison: 'head-only',
    risk: { level: 'high', reason: 'PR 1684 changes recall-channel behavior visible to users and requests.' },
    source: `requirement:${id.toLowerCase()}`,
    oracle,
    evidence: ['browser-dom', 'browser-request', 'browser-screenshot'],
    timeoutMs: 60_000,
    action: {
      kind: 'browser', baseUrl: 'http://127.0.0.1:3000', routeMocks: [],
      steps: [{ op: 'goto', path: '/knowledge' }, ...steps],
    },
  };
}

export const PR_1684_RUNTIME_PLAN: TestPlan = {
  version: 1,
  items: [
    browserRiskItem(
      'RECALL-LAST-CHANNEL',
      '最后一个召回通道不可取消',
      '至少保留一个通道；最后一个已选通道不可取消，且页面保持可操作状态。',
      [{ op: 'assertVisible', locator: { by: 'text', value: '召回通道' } }],
    ),
    browserRiskItem(
      'RECALL-STATE-MODES',
      'dense-only、bm25-only 与 mixed 状态可达',
      'dense-only、bm25-only 和 mixed 三种选择状态都可达且保持选择结果。',
      [{ op: 'assertVisible', locator: { by: 'text', value: 'dense' } }],
    ),
    browserRiskItem(
      'RECALL-PAYLOAD-MAPPING',
      'recall_channels 请求与 query_function 兼容映射',
      '提交请求包含 recall_channels，并按兼容规则映射 query_function。',
      [{ op: 'assertRequestJson', urlPattern: '**', path: '/recall_channels', equals: ['dense', 'bm25'] }],
    ),
    browserRiskItem(
      'RECALL-RRF-WEIGHTS',
      'RRF 仅在 mixed 状态显示',
      'RRF 仅在 mixed 状态可见，dense 与 bm25 权重互补且总和为 100%。',
      [{ op: 'assertVisible', locator: { by: 'text', value: 'RRF' } }],
    ),
    browserRiskItem(
      'RECALL-RESULT-SUMMARY',
      '结果摘要匹配所选召回通道',
      '结果摘要准确匹配当前选择的 dense、bm25 或 mixed 通道。',
      [{ op: 'assertVisible', locator: { by: 'text', value: '结果摘要' } }],
    ),
  ],
  generatedArtifacts: [],
  gaps: [],
};
