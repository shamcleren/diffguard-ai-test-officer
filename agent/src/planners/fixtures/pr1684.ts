import type { CollectedContext } from '../../collectors/contextCollector.js';
import type { RepositoryScan } from '../../scanners/repositoryScanner.js';
import type { ChangeAnalysis } from '../../types.js';
import type { TestPlan, TestPlanItem } from '../testPlan.js';
import type { CheckoutEvidence } from '../genericTestPlanPlanner.js';

const CHANGED_PATHS = [
  'src/frontend/sdk/src/hooks/use-knowledge-http.ts',
  'src/frontend/sdk/src/http/helper/knowledge.ts',
  'src/frontend/sdk/src/types/knowledge.ts',
  'src/frontend/website/lib/client/src/common/knowledge-pipeline.ts',
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue',
  'src/frontend/website/lib/client/src/hooks/use-knowledge-search-setting.ts',
  'src/frontend/website/lib/client/src/http/helper/knowledge.ts',
  'src/frontend/website/lib/client/src/http/modules/knowledge.ts',
  'src/frontend/website/lib/client/src/types/knowledge.ts',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/components/search-result.vue',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/components/search-settings.vue',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase/children/render-knowledge.vue',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase/components/knowledge-table.vue',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase/components/knowledge-tools.vue',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase/components/knowledgebase-dialog.vue',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase/components/knowledgebase-title.vue',
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase/index.vue',
  'src/frontend/website/tests/knowledge-upload-formats.test.mjs',
] as const;

export const PR_1684_WEB_BASE_URL = 'http://127.0.0.1:3000';
export const PR_1684_QUERY_ENDPOINT = '/api/proxy/bkaidev/resource/knowledgebase/v1/knowledgebase/query/';

export const PR_1684_CONTEXT: CollectedContext = {
  diffText: [
    'diff --git a/src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue b/src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue',
    '+label="检索方式"',
    '+:description="可多选召回通道，至少选择一个；多选时结果按 RRF 融合"',
    '+name: "语义检索", tips: "使用向量（dense）检索的结果返回"',
    '+name: "BM25 词法检索", tips: "使用 BM25 词法（关键字 / 精确实体）检索的结果返回"',
    '+// 不能全空（最后一个不可取消）',
    '+<span>RRF 融合权重</span>',
    '+<span>语义检索：{{ rrfVectorWeightPercent }}%</span>',
    '+<span>BM25 词法：{{ 100 - rrfVectorWeightPercent }}%</span>',
    'diff --git a/src/frontend/website/lib/client/src/http/helper/knowledge.ts b/src/frontend/website/lib/client/src/http/helper/knowledge.ts',
    '+recall_channels: data.recallChannels?.length ? data.recallChannels : ["dense"]',
    '+rrf_weights: data.rrfWeights',
    'diff --git a/src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/components/search-result.vue b/src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/components/search-result.vue',
    '+name: "检索方式", value: recallChannelsLabel()',
    '+name: "RRF 融合权重", value: formatRrfWeights()',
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
    title: 'feat: 知识库前端支持 recall_channels 多选召回通道（BM25 词法） --story=135931166',
    cloneUrl: 'https://github.com/TencentBlueKing/bk-aidev.git',
    prNumber: 1684,
    baseRef: 'develop', baseSha: 'cc3b276153f41131a0721476226520f4293f230d',
    headRef: 'dev/1070093903135931166-kb-frontend-bm25', headSha: '7fa9be41159280bbd2d63b3a93dc4d2bbd031df4',
  },
};

export const PR_1684_CHECKOUT_EVIDENCE: CheckoutEvidence = {
  revision: '7fa9be41159280bbd2d63b3a93dc4d2bbd031df4',
  relevantFileClips: [
    {
      path: 'src/frontend/website/lib/client/src/router/index.ts',
      content: `const KnowledgebaseSearch = () => import('../views/agent-develop/children/knowledgebase-search/index.vue');
{
  path: 'agent-develop',
  component: AgentDevelop,
  redirect: '/agent-develop/agent/list',
  children: [{
    path: 'knowledgebase-search',
    name: 'knowledgebase-search',
    component: KnowledgebaseSearch,
  }],
}`,
    },
    {
      path: 'src/frontend/website/lib/client/src/http/modules/knowledge.ts',
      content: `const apiPrefix = '/api/proxy/bkaidev/resource/knowledgebase/v1';
export const queryKnowledge = (data: IKnowledgeQuery) => fetch
  .post<IKnowledgeQueryResultApi>(\`${'${apiPrefix}'}/knowledgebase/query/\`, transferKnowledgeQueryParam(data), { timeout: 300000 })
  .then(transferKnowledgeQueryResultApi);`,
    },
    {
      path: 'src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue',
      content: `<bk-form-item required label="检索方式" :description="'可多选召回通道，至少选择一个；多选时结果按 RRF 融合'">
  <section v-for="recallChannel in recallChannelOptions" :key="recallChannel.id" />
  <span>RRF 融合权重</span>
  <bk-slider class="settings-query-param-item-slider g-flex-1" :model-value="rrfVectorWeightPercent" />
  <span>语义检索：{{ rrfVectorWeightPercent }}%</span>
  <span>BM25 词法：{{ rrfFulltextWeightPercent }}%</span>
</bk-form-item>
const recallChannelOptions = [
  { id: 'dense', disabled: false, name: '语义检索', tips: '使用向量（dense）检索的结果返回' },
  { id: 'bm25', disabled: false, name: 'BM25 词法检索', tips: '使用 BM25 词法（关键字 / 精确实体）检索的结果返回' },
];
const currentRecallChannels = computed(() => props.knowledgeQuerySetting?.recallChannels?.length
  ? props.knowledgeQuerySetting.recallChannels : ['dense']);`,
    },
    {
      path: 'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/index.vue',
      content: `<bk-input v-model="knowledgeQuery.query" placeholder="请输入检索内容" />
<bk-button theme="primary" :loading="isQueryLoading" @click="handleTest">
  测试
</bk-button>`,
    },
    {
      path: 'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/components/search-result.vue',
      content: `<section v-if="knowledgeQueryResult" class="search-result-main">
  <ul class="search-params"><li v-for="item in params">{{ item.name }} {{ item.value }}</li></ul>
</section>
const RECALL_CHANNEL_LABELS = { dense: '语义检索', bm25: 'BM25 词法检索' };
const recallChannelsLabel = () => channels.map(channel => RECALL_CHANNEL_LABELS[channel]).join(' + ');
const params = computed(() => [{ name: '检索方式', value: recallChannelsLabel() }]);`,
    },
  ],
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
  entrypoints: {}, relevantFiles: [...CHANGED_PATHS.slice(0, 10)],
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

const querySuccessMock = (): Extract<TestPlanItem['action'], { kind: 'browser' }>['routeMocks'][number] => ({
  urlPattern: PR_1684_QUERY_ENDPOINT,
  method: 'POST',
  status: 200,
  body: { result: true, code: 0, message: 'ok', data: { documents: [] } },
});

function browserRiskItem(
  id: string,
  title: string,
  oracle: string,
  steps: Extract<TestPlanItem['action'], { kind: 'browser' }>['steps'],
  routeMocks: Extract<TestPlanItem['action'], { kind: 'browser' }>['routeMocks'] = [],
): TestPlanItem {
  return {
    id, title, comparison: 'head-only',
    risk: { level: 'high', reason: 'PR 1684 changes recall-channel behavior visible to users and requests.' },
    source: `requirement:${id.toLowerCase()}`,
    oracle,
    evidence: ['browser-dom', 'browser-request', 'browser-screenshot'],
    timeoutMs: 60_000,
    action: {
      kind: 'browser', baseUrl: PR_1684_WEB_BASE_URL, routeMocks,
      steps: [{ op: 'goto', path: '/agent-develop/knowledgebase-search' }, ...steps],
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
      [
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'assertText', locator: { by: 'label', value: '检索方式' }, value: '语义检索' },
      ],
    ),
    browserRiskItem(
      'RECALL-STATE-MODES',
      'dense-only、bm25-only 与 mixed 状态可达',
      'dense-only、bm25-only 和 mixed 三种选择状态都可达且保持选择结果。',
      [
        { op: 'assertText', locator: { by: 'label', value: '检索方式' }, value: '语义检索' },
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'assertText', locator: { by: 'label', value: '检索方式' }, value: '语义检索 + BM25 词法检索' },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'assertText', locator: { by: 'label', value: '检索方式' }, value: 'BM25 词法检索' },
      ],
    ),
    browserRiskItem(
      'RECALL-PAYLOAD-MAPPING',
      'recall_channels 请求与 query_function 兼容映射',
      '提交请求包含 recall_channels，并按兼容规则映射 query_function。',
      [
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'dense query' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_ENDPOINT, path: '/recall_channels', equals: ['dense'] },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_ENDPOINT, path: '/query_function', equals: 'semantic' },
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'bm25 query' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_ENDPOINT, path: '/recall_channels', equals: ['bm25'] },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_ENDPOINT, path: '/query_function', equals: 'semantic' },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'mixed query' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_ENDPOINT, path: '/recall_channels', equals: ['dense', 'bm25'] },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_ENDPOINT, path: '/query_function', equals: 'mixed' },
      ],
      [querySuccessMock()],
    ),
    browserRiskItem(
      'RECALL-RRF-WEIGHTS',
      'RRF 仅在 mixed 状态显示',
      'RRF 仅在 mixed 状态可见，dense 与 bm25 权重互补且总和为 100%。',
      [
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'assertVisible', locator: { by: 'text', value: 'RRF 融合权重' } },
        { op: 'fill', locator: { by: 'css', value: '.settings-query-param-item-slider' }, value: '60' },
        { op: 'assertText', locator: { by: 'text', value: '语义检索' }, value: '60%' },
        { op: 'assertText', locator: { by: 'text', value: 'BM25 词法检索' }, value: '40%' },
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'assertHidden', locator: { by: 'text', value: 'RRF 融合权重' } },
      ],
    ),
    browserRiskItem(
      'RECALL-RESULT-SUMMARY',
      '结果摘要匹配所选召回通道',
      '结果摘要准确匹配当前选择的 dense、bm25 或 mixed 通道。',
      [
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'dense summary' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertText', locator: { by: 'css', value: '.search-result-main .search-params' }, value: '语义检索' },
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'mixed summary' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertText', locator: { by: 'css', value: '.search-result-main .search-params' }, value: '语义检索 + BM25 词法检索' },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'bm25 summary' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertText', locator: { by: 'css', value: '.search-result-main .search-params' }, value: 'BM25 词法检索' },
      ],
      [querySuccessMock()],
    ),
  ],
  generatedArtifacts: [],
  gaps: [],
};
