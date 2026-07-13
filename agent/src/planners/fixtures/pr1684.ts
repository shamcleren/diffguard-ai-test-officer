import type { CollectedContext } from '../../collectors/contextCollector.js';
import type { RepositoryScan } from '../../scanners/repositoryScanner.js';
import type { ChangeAnalysis } from '../../types.js';
import type { TestPlan, TestPlanItem } from '../testPlan.js';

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
export const PR_1684_QUERY_URL = `${PR_1684_WEB_BASE_URL}${PR_1684_QUERY_ENDPOINT}`;

export const PR_1684_CONTEXT: CollectedContext = {
  diffText: [
    '@@ -30,22 +31,22 @@',
    '     <bk-form-item',
    '       required',
    '       label="检索方式"',
    '+      :description="\'可多选召回通道，至少选择一个；多选时结果按 RRF 融合\'"',
    '     >',
    '       <section',
    '-        v-for="queryFunction in queryFunctions"',
    '-        :key="queryFunction.id"',
    '+        v-for="recallChannel in recallChannelOptions"',
    '+        :key="recallChannel.id"',
    '@@ -68,6 +69,31 @@',
    '+        <section',
    '+          v-if="isMultiChannel"',
    '+          class="settings-query-param-item column-span-2"',
    '+        >',
    '+          <span class="settings-query-param-item-label radio-label">',
    '+            RRF 融合权重',
    '+          </span>',
    '+              <span>语义检索：{{ rrfVectorWeightPercent }}%</span>',
    '+              <span>BM25 词法：{{ rrfFulltextWeightPercent }}%</span>',
    '+// 召回通道（多选复选框）：dense=语义，bm25=词法；至少一个，不能全空。',
    '+// 切换召回通道：勾选新增、取消移除；不能全空（最后一个不可取消）。',
    '+  rrf_weights: data.rrfWeights,',
    '+  recall_channels: data.recallChannels?.length ? data.recallChannels : [\'dense\'],',
    '+const formatRrfWeights = () => {',
    '       name: \'检索方式\',',
    '+      value: recallChannelsLabel(),',
    '+      name: \'RRF 融合权重\',',
    '+      value: formatRrfWeights(),',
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

export const PR_1684_HEAD_FILE_EXCERPTS = Object.freeze({
  'src/frontend/website/lib/client/src/router/index.ts': [
    `const KnowledgebaseSearch = () => import(/* webpackChunkName: "KnowledgebaseSearch" */ '../views/agent-develop/children/knowledgebase-search/index.vue');`,
    `        {
          path: 'agent-develop',
          name: 'agent-develop',
          component: AgentDevelop,
          redirect: '/agent-develop/agent/list',
          children: [`,
    `            {
              path: 'knowledgebase-search',
              name: 'knowledgebase-search',
              component: KnowledgebaseSearch,
              meta: {
                permissions: [PlatformPermissionAction.AccessPlatform],
              },
            },`,
  ].join('\n'),
  'src/frontend/website/lib/client/src/http/modules/knowledge.ts': [
    `const apiPrefix = '/api/proxy/bkaidev/resource/knowledgebase/v1';`,
    `// 查询知识
export const queryKnowledge = (data: IKnowledgeQuery) => fetch
  .post<IKnowledgeQueryResultApi>(\`\${apiPrefix}/knowledgebase/query/\`, transferKnowledgeQueryParam(data), { timeout: 300000 })
  .then(transferKnowledgeQueryResultApi);`,
  ].join('\n'),
  'src/frontend/website/lib/client/src/components/knowledge/search-setting/index.vue': [
    `    <bk-form-item
      required
      label="检索方式"
      :description="'可多选召回通道，至少选择一个；多选时结果按 RRF 融合'"
    >
      <section
        v-for="recallChannel in recallChannelOptions"
        :key="recallChannel.id"
        class="settings-query-function g-flex-row"
        @click="recallChannel.disabled || disabled ? null : handleRecallChannelToggle(recallChannel.id)"
      >
        <i :class="recallChannel.icon"></i>
        <h3 class="settings-query-function-title g-flex g-flex-col">
          <span class="settings-query-function-title-name">{{ recallChannel.name }}</span>
          <span class="settings-query-function-title-tips">{{ recallChannel.tips }}</span>
        </h3>
        <bk-checkbox
          :disabled="recallChannel.disabled || disabled"
          :model-value="isRecallChannelChecked(recallChannel.id)"
        />
      </section>
    </bk-form-item>
    <bk-form-item
      label="检索参数"
    >
      <section class="settings-query-param">
        <section class="settings-query-param-item column-span-2">
          <span class="settings-query-param-item-label">
            文档片段数
          </span>
          <render-slider
            :model-value="knowledgeQuerySetting?.documentFragmentCount"
            :min-value="0"
            :max-value="100"
            :show-between-label="true"
            :disabled="disabled"
            :show-tip="true"
            :step="1"
            @update:model-value="handleQueryChange('documentFragmentCount', $event)"
          />
        </section>
        <section
          v-if="isMultiChannel"
          class="settings-query-param-item column-span-2"
        >
          <span class="settings-query-param-item-label radio-label">
            RRF 融合权重
          </span>
          <section class="g-flex-row">
            <bk-slider
              class="settings-query-param-item-slider g-flex-1"
              :model-value="rrfVectorWeightPercent"
              :min-value="0"
              :max-value="100"
              :step="5"
              :show-between-label="true"
              :disable="disabled"
              show-tip
              @update:model-value="handleRrfWeightChange"
            />
            <section class="rrf-weight-tips">
              <span>语义检索：{{ rrfVectorWeightPercent }}%</span>
              <span>BM25 词法：{{ rrfFulltextWeightPercent }}%</span>`,
    `const rrfFulltextWeightPercent = computed(() => 100 - rrfVectorWeightPercent.value);

// 召回通道（多选复选框）：dense=语义，bm25=词法；至少一个，不能全空。
const recallChannelOptions = [
  {
    id: 'dense',
    disabled: false,
    icon: 'bkaidev-icon bkaidev-tubiao-2',
    name: '语义检索',
    tips: '使用向量（dense）检索的结果返回',
  },
  {
    id: 'bm25',
    disabled: false,
    icon: 'bkaidev-icon bkaidev-hunhejiansuo',
    name: 'BM25 词法检索',
    tips: '使用 BM25 词法（关键字 / 精确实体）检索的结果返回',
  },
];

const currentRecallChannels = computed<string[]>(() => {
  const channels = props.knowledgeQuerySetting?.recallChannels;
  return channels?.length ? channels : ['dense'];
});

// 多通道（>=2）时才展示 RRF 融合权重
const isMultiChannel = computed(() => currentRecallChannels.value.length >= 2);

const isRecallChannelChecked = (channelId: string) => currentRecallChannels.value.includes(channelId);

// 切换召回通道：勾选新增、取消移除；不能全空（最后一个不可取消）。
// 同时按通道数派生 queryFunction 以兼容旧字段（后端以 recall_channels 优先）。
const handleRecallChannelToggle = (channelId: string) => {
  const current = [...currentRecallChannels.value];
  const index = current.indexOf(channelId);
  let next: string[];
  if (index > -1) {
    if (current.length <= 1) return;
    next = current.filter(item => item !== channelId);`,
  ].join('\n'),
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/index.vue': `          <auto-height-textarea
            v-model="knowledgeQuery.query"
            :height="200"
            :max-height="200"
            placeholder="请输入检索内容"
          />
        </bk-form-item>
        <section class="search-main-footer">
          <bk-button
            theme="primary"
            :loading="isQueryLoading"
            @click="handleTest"
          >
            测试
          </bk-button>`,
  'src/frontend/website/lib/client/src/views/agent-develop/children/knowledgebase-search/components/search-result.vue': [
    `<template>
  <bk-loading
    :loading="isQueryLoading"
  >
    <section
      v-if="knowledgeQueryResult"
      class="search-result-main"
    >
      <h3 class="result-title">检索参数</h3>
      <ul class="search-params">
        <li
          v-for="item in params"
          :key="item.name"
          class="search-params-item"
        >`,
    `const formatRrfWeights = () => {
  const vectorWeight = props.knowledgeQuery?.rrfWeights?.vector ?? 0.5;
  const normalizedVectorWeight = Math.min(Math.max(Number(vectorWeight) || 0, 0), 1);
  const vectorPercent = Math.round(normalizedVectorWeight * 100);
  return \`语义检索 \${vectorPercent}% / BM25 词法 \${100 - vectorPercent}%\`;
};

const RECALL_CHANNEL_LABELS: Record<string, string> = {
  dense: '语义检索',
  bm25: 'BM25 词法检索',
};
const recallChannelsLabel = () => {
  const channels = props.knowledgeQuery?.recallChannels?.length
    ? props.knowledgeQuery.recallChannels
    : ['dense'];
  return channels.map(channel => RECALL_CHANNEL_LABELS[channel] || channel).join(' + ');
};

const params = computed(() => {
  return [
    {
      name: '查询运行态',
      value: '自动按索引产物匹配',
    },
    {
      name: '检索方式',
      value: recallChannelsLabel(),
    },
    {
      name: '文档片段数',
      value: props.knowledgeQuery?.documentFragmentCount,
    },
    ...((props.knowledgeQuery?.recallChannels?.length ?? 0) >= 2 ? [{
      name: 'RRF 融合权重',
      value: formatRrfWeights(),
    }] : []),`,
  ].join('\n'),
} as const);

export const PR_1684_EVIDENCE_PATHS = Object.freeze(Object.keys(PR_1684_HEAD_FILE_EXCERPTS).sort());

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
  urlPattern: PR_1684_QUERY_URL,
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
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_URL, path: '/recall_channels', equals: ['dense'] },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_URL, path: '/query_function', equals: 'semantic' },
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'bm25 query' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_URL, path: '/recall_channels', equals: ['bm25'] },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_URL, path: '/query_function', equals: 'semantic' },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
        { op: 'fill', locator: { by: 'placeholder', value: '请输入检索内容' }, value: 'mixed query' },
        { op: 'click', locator: { by: 'role', value: 'button', name: '测试' } },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_URL, path: '/recall_channels', equals: ['dense', 'bm25'] },
        { op: 'assertRequestJson', urlPattern: PR_1684_QUERY_URL, path: '/query_function', equals: 'mixed' },
      ],
      [querySuccessMock()],
    ),
    browserRiskItem(
      'RECALL-RRF-WEIGHTS',
      'RRF 仅在 mixed 状态显示',
      'RRF 仅在 mixed 状态可见，dense 与 bm25 权重互补且总和为 100%。',
      [
        { op: 'assertHidden', locator: { by: 'text', value: 'RRF 融合权重' } },
        { op: 'click', locator: { by: 'text', value: 'BM25 词法检索' } },
        { op: 'assertVisible', locator: { by: 'text', value: 'RRF 融合权重' } },
        { op: 'fill', locator: { by: 'css', value: '.settings-query-param-item-slider' }, value: '60' },
        { op: 'assertText', locator: { by: 'text', value: '语义检索' }, value: '60%' },
        { op: 'assertText', locator: { by: 'text', value: 'BM25 词法检索' }, value: '40%' },
        { op: 'click', locator: { by: 'text', value: '语义检索' } },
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
