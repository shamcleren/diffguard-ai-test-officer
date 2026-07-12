import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { CollectedContext } from '../collectors/contextCollector.js';
import type { AgentRuntime, StructuredTurnInput } from '../runtime/agentRuntime.js';
import { stringifyCanonicalJson } from '../runtime/canonicalJson.js';
import { createDiagnosticSanitizer } from '../runtime/diagnosticSanitizer.js';
import type { RepositoryScan } from '../scanners/repositoryScanner.js';
import type { ChangeAnalysis } from '../types.js';
import { TEST_PLAN_LIMITS, TEST_PLAN_SCHEMA, type TestPlan, type TestPlanItem } from './testPlan.js';
import { TEST_PLAN_JSON_SCHEMA } from './testPlanJsonSchema.js';

export const PLANNER_PROMPT_LIMITS = Object.freeze({
  totalBytes: 64 * 1024,
  diffCharacters: 16_000,
  requirementCharacters: 6_000,
  changedPaths: 128,
  relevantFiles: 40,
  commands: 64,
  components: 32,
  analysisEntries: 64,
  fieldCharacters: 2_048,
  repairCharacters: 24_000,
  repairIssues: 20,
  deterministicBaselineItems: 30,
  runtimeAdditions: 20,
});

export interface PlanGenericTestsInput {
  context: CollectedContext;
  scan: RepositoryScan;
  changeAnalysis: ChangeAnalysis;
  runtime: AgentRuntime;
  browserMock: 'allow' | 'deny';
  /** Trusted browser harness base URL; the runtime may not invent another origin. */
  webBaseUrl?: string;
}

interface RiskRequirement {
  id: string;
  text: string;
  matches: (item: TestPlanItem, trustedBrowserBaseUrl: string | undefined) => boolean;
}

interface PlanningPromptPayload {
  policy: Record<string, unknown>;
  checkout: unknown;
  changedPaths: string[];
  diffClips: string;
  requirementText: string;
  repositoryScan: {
    rootDir: string;
    packageManager?: string;
    components: Array<{ id: string; root: string; role: string; runtime: string; framework?: string }>;
    commands: Array<{ name: string; bin: string; args: string[]; cwd: string; source: string }>;
    entrypoints: { web?: string; api?: string };
    relevantFiles: string[];
    gaps: Array<{ code: string; detail: string }>;
  };
  changeAnalysis: {
    summary: string;
    riskLevel: string;
    changedFiles: Array<{ path: string; changeType: string; role: string; risk: string; reason: string }>;
    impactedApis: string[];
    impactedPages: string[];
    impactedJourneys: string[];
    riskReasons: string[];
  };
  riskHints: string[];
  highRiskRequirements: Array<{ id: string; text: string }>;
  deterministicBaseline: TestPlanItem[];
  outputContract: typeof TEST_PLAN_JSON_SCHEMA;
}

const RECALL_REQUIREMENTS: readonly RiskRequirement[] = Object.freeze([
  {
    id: 'recall-last-channel',
    text: 'Verify that at least one recall channel remains selected and the last selected channel cannot be removed.',
    matches: (item, trusted) => matchesRecallBrowserItem(item, 'recall-last-channel', trusted, (steps) => {
      let lastClickIndex = -1;
      for (let index = steps.length - 1; index >= 0; index -= 1) {
        if (steps[index]?.op === 'click') { lastClickIndex = index; break; }
      }
      const lastClick = steps[lastClickIndex];
      if (lastClick?.op !== 'click') return false;
      return steps.slice(lastClickIndex + 1).some((step) => (step.op === 'assertHidden'
        && /(?:取消|remove|deselect|cancel)/i.test(step.locator.value)
        && step.locator.value.includes(lastClick.locator.value))
        || (step.op === 'assertText' && step.value.includes(lastClick.locator.value)));
    }) && /(?:最后一个[^\n]{0,80}不可取消|last[^\n]{0,80}(?:cannot|must not)[^\n]{0,40}(?:remove|cancel|deselect))/i.test(item.oracle),
  },
  {
    id: 'recall-state-modes',
    text: 'Verify dense-only, bm25-only, and mixed recall-channel states are independently reachable.',
    matches: (item, trusted) => matchesRecallBrowserItem(item, 'recall-state-modes', trusted, (steps) => {
      const assertions = steps.filter((step) => step.op === 'assertText').map((step) => step.value.toLowerCase());
      const denseOnly = assertions.some((value) => /(?:dense|语义检索)/.test(value) && !/(?:bm25|词法)/.test(value));
      const bm25Only = assertions.some((value) => /(?:bm25|词法)/.test(value) && !/(?:dense|语义检索)/.test(value));
      const mixed = assertions.some((value) => /(?:dense|语义检索)/.test(value) && /(?:bm25|词法)/.test(value));
      return steps.filter((step) => step.op === 'click').length >= 3 && denseOnly && bm25Only && mixed;
    }) && /dense[- ]?only/i.test(item.oracle) && /bm25[- ]?only/i.test(item.oracle) && /mixed/i.test(item.oracle),
  },
  {
    id: 'recall-payload-mapping',
    text: 'Verify request payload recall_channels and its compatibility mapping to query_function.',
    matches: (item, trusted) => matchesRecallBrowserItem(item, 'recall-payload-mapping', trusted, (steps) => {
      const assertions = steps.filter((step) => step.op === 'assertRequestJson');
      const recall = assertions.find((step) => step.path === '/recall_channels');
      const query = assertions.find((step) => step.path === '/query_function');
      return Boolean(recall && query
        && Array.isArray(recall.equals) && recall.equals.length > 0
        && typeof query.equals === 'string' && query.equals.trim().length > 0);
    }, 'browser-request') && /recall_channels/i.test(item.oracle) && /query_function/i.test(item.oracle),
  },
  {
    id: 'recall-rrf-weights',
    text: 'Verify RRF is exposed only for mixed recall and dense/bm25 weights complement to 100%.',
    matches: (item, trusted) => matchesRecallBrowserItem(item, 'recall-rrf-weights', trusted, (steps) => {
      const visibleIndex = steps.findIndex((step) => step.op === 'assertVisible' && /rrf/i.test(step.locator.value));
      const hiddenIndex = steps.findIndex((step, index) => index > visibleIndex && step.op === 'assertHidden' && /rrf/i.test(step.locator.value));
      const clicks = steps.flatMap((step, index) => step.op === 'click' ? [index] : []);
      const fills = steps.filter((step, index) => index > visibleIndex && index < hiddenIndex
        && step.op === 'fill' && /rrf/i.test(step.locator.value));
      const semantic = steps.flatMap((step) => step.op === 'assertText' && /(?:语义|dense)/i.test(step.locator.value)
        ? [parsePercent(step.value)] : []).filter((value): value is number => value !== undefined);
      const bm25 = steps.flatMap((step) => step.op === 'assertText' && /(?:bm25|词法)/i.test(step.locator.value)
        ? [parsePercent(step.value)] : []).filter((value): value is number => value !== undefined);
      return visibleIndex > 0 && hiddenIndex > visibleIndex
        && clicks.some((index) => index < visibleIndex) && clicks.some((index) => index > visibleIndex && index < hiddenIndex)
        && fills.length >= 1
        && semantic.some((left) => bm25.some((right) => left + right === 100));
    }) && /rrf/i.test(item.oracle) && /mixed/i.test(item.oracle) && /(?:100\s*%|总和[^\n]{0,20}100|互补)/i.test(item.oracle),
  },
  {
    id: 'recall-result-summary',
    text: 'Verify the result summary matches the selected recall channels.',
    matches: (item, trusted) => matchesRecallBrowserItem(item, 'recall-result-summary', trusted, (steps) => {
      const clickIndex = steps.findIndex((step) => step.op === 'click');
      return clickIndex >= 0 && steps.slice(clickIndex + 1).some((step) => step.op === 'assertText'
        && /(?:语义|dense|bm25|词法)/i.test(step.value));
    }) && /(?:结果摘要|result summary)/i.test(item.oracle) && /(?:选择|selected|channel|通道)/i.test(item.oracle),
  },
]);

function matchesRecallBrowserItem(
  item: TestPlanItem,
  requirementId: string,
  trustedBrowserBaseUrl: string | undefined,
  matchesSteps: (steps: Extract<TestPlanItem['action'], { kind: 'browser' }>['steps']) => boolean,
  requiredEvidence = 'browser-dom',
): boolean {
  return item.source === `requirement:${requirementId}`
    && item.risk.level === 'high'
    && item.action.kind === 'browser'
    && isTrustedBrowserBaseUrl(item.action.baseUrl, trustedBrowserBaseUrl)
    && item.evidence.some((entry) => evidenceKind(entry) === requiredEvidence)
    && matchesSteps(item.action.steps);
}

function evidenceKind(entry: TestPlanItem['evidence'][number]): string {
  return typeof entry === 'string' ? entry : entry.kind;
}

function parsePercent(value: string): number | undefined {
  const match = value.match(/(?:^|\D)(100|[0-9]{1,2})\s*%/);
  return match ? Number(match[1]) : undefined;
}

class CandidateValidationError extends Error {
  constructor(readonly issues: string[], readonly candidate?: TestPlan) {
    super('Agent test-plan candidate did not satisfy the bounded planning contract.');
    this.name = 'CandidateValidationError';
  }
}

export async function planGenericTests(input: PlanGenericTestsInput): Promise<TestPlan> {
  const sanitizer = createDiagnosticSanitizer(process.env, PLANNER_PROMPT_LIMITS.totalBytes);
  const { baseline, gaps: baselineGaps } = buildDeterministicBaseline(input.scan, input.changeAnalysis);
  const requirements = deriveRiskRequirements(input.context, input.changeAnalysis);
  const trustedBrowserBaseUrl = normalizeTrustedBrowserBaseUrl(input.webBaseUrl ?? input.scan.entrypoints.web);
  const planningPrompt = await buildPlanningPrompt(input, baseline, requirements, trustedBrowserBaseUrl, sanitizer);

  let candidate: TestPlan | undefined;
  let firstFailure: unknown;
  try {
    candidate = await generateCandidate(input.runtime, {
      task: 'test-planning',
      systemPrompt: planningPrompt.systemPrompt,
      userPrompt: planningPrompt.userPrompt,
      schema: TEST_PLAN_SCHEMA,
    });
    validateCandidateSemantics(candidate, requirements, input.browserMock, trustedBrowserBaseUrl);
  } catch (error) {
    firstFailure = error;
  }

  if (!candidate || firstFailure) {
    if (!isRepairableFailure(firstFailure)) {
      return handleRuntimeFailure(
        input.runtime, baseline, baselineGaps, requirements, input.changeAnalysis.riskLevel,
        hasUntrustedBrowserCandidate(candidate, trustedBrowserBaseUrl),
      );
    }
    try {
      const repairPrompt = buildRepairPrompt(firstFailure, candidate, input.browserMock, sanitizer);
      candidate = await generateCandidate(input.runtime, {
        task: 'test-planning-repair',
        systemPrompt: planningPrompt.systemPrompt,
        userPrompt: repairPrompt,
        schema: TEST_PLAN_SCHEMA,
      });
      validateCandidateSemantics(candidate, requirements, input.browserMock, trustedBrowserBaseUrl);
    } catch {
      return handleRuntimeFailure(
        input.runtime, baseline, baselineGaps, requirements, input.changeAnalysis.riskLevel,
        hasUntrustedBrowserCandidate(candidate, trustedBrowserBaseUrl),
      );
    }
  }

  const merged = mergePlans(baseline, baselineGaps, candidate, requirements, trustedBrowserBaseUrl, sanitizer);
  const missing = missingRequirementIds(merged.items, requirements, trustedBrowserBaseUrl);
  if (missing.length > 0) {
    return handleRuntimeFailure(input.runtime, baseline, baselineGaps, requirements, input.changeAnalysis.riskLevel);
  }
  return TEST_PLAN_SCHEMA.parse(merged);
}

async function generateCandidate(
  runtime: AgentRuntime,
  turn: StructuredTurnInput<typeof TEST_PLAN_SCHEMA>,
): Promise<TestPlan> {
  const result = await runtime.generateStructured(turn);
  return TEST_PLAN_SCHEMA.parse(result.value);
}

function buildDeterministicBaseline(
  scan: RepositoryScan,
  analysis: ChangeAnalysis,
): { baseline: TestPlanItem[]; gaps: TestPlan['gaps'] } {
  const baseline: TestPlanItem[] = [];
  const gaps: TestPlan['gaps'] = [];
  const commands = [...scan.commands]
    .filter((command) => ['lint', 'typecheck', 'unit', 'build'].includes(command.name))
    .sort(compareCommands);
  const idCounts = new Map<string, number>();
  let baselineTruncated = false;

  for (const command of commands) {
    if (!isTask6SafeDirectCommand(command.bin, command.args)) {
      gaps.push({
        code: 'unsafe-detected-command',
        detail: `Skipped detected ${command.name} command because it is not an approved direct executor.`,
        severity: 'warning',
      });
      continue;
    }
    if (baseline.length >= PLANNER_PROMPT_LIMITS.deterministicBaselineItems) {
      baselineTruncated = true;
      continue;
    }
    const rootSlug = command.cwd === '.' ? 'ROOT' : slug(command.cwd);
    const baseId = clipId(`NATIVE-${command.name.toUpperCase()}-${rootSlug}`);
    const count = (idCounts.get(baseId) ?? 0) + 1;
    idCounts.set(baseId, count);
    const id = count === 1 ? baseId : withIdSuffix(baseId, count);
    baseline.push({
      id,
      title: `Run ${command.name} in ${command.cwd}`,
      comparison: 'base-head',
      risk: {
        level: analysis.riskLevel === 'high' ? 'medium' : analysis.riskLevel,
        reason: `Detected ${command.name} regression command from repository evidence.`,
      },
      source: `repository-scan:${command.source}`,
      oracle: 'The approved direct command exits with code 0; base/head evidence distinguishes regressions from existing failures.',
      evidence: ['native-exit', 'native-stdout'],
      timeoutMs: command.name === 'build' ? 600_000 : 300_000,
      action: {
        kind: 'native',
        command: { bin: command.bin, args: [...command.args], cwd: command.cwd, envKeys: [] },
        expectedExitCode: 0,
      },
    });
  }
  if (baselineTruncated) gaps.push({
    code: 'deterministic-baseline-truncated',
    detail: `Deterministic native coverage is limited to ${PLANNER_PROMPT_LIMITS.deterministicBaselineItems} stably sorted commands.`,
    severity: 'warning',
  });
  return { baseline, gaps: deduplicateGaps(gaps) };
}

function isTask6SafeDirectCommand(bin: string, args: readonly string[]): boolean {
  const lower = bin.toLowerCase();
  if (lower === 'eslint') return safeEslintArgs(args);
  if (lower === 'tsc') return safeTscArgs(args);
  if (lower === 'vitest') return args[0] === 'run' && args.slice(1).every(isSafeRelativeToolPath);
  if (lower === 'jest') return args.every((arg) => !/^(?:-u|--updateSnapshot|--outputFile|--json)(?:=|$)/.test(arg)
    && (['--runInBand', '--ci', '--passWithNoTests'].includes(arg) || isSafeRelativeToolPath(arg)));
  if (lower === 'go') return args[0] === 'test'
    && args.slice(1).every((arg) => /^(?:\.\/?(?:\.\.\.)?|[A-Za-z0-9_./-]+|-(?:race|short|v)|-(?:run|count|timeout)=[A-Za-z0-9_./^$*+?=:-]+)$/.test(arg));
  if (lower === 'pytest') return args.length === 0 || args.every((arg) => /^(?:-q|-v|-x|--disable-warnings|--maxfail=[0-9]+|--tb=(?:auto|long|short|line|native|no)|(?:[A-Za-z0-9_.-]+\/)*(?:tests?|test_[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+_test)(?:\.py)?(?:::[A-Za-z0-9_\[\].-]+)*)$/.test(arg));
  if (lower === 'mvn') return args.includes('test') && args.every((arg) => arg === 'test' || ['-q', '-B', '--batch-mode', '-e'].includes(arg));
  if (lower === 'gradle') return safeGradleTestArgs(args);
  return false;
}

function safeEslintArgs(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (/^(?:--fix(?:-dry-run)?|--output-file|-o|--cache(?:-location)?)(?:=|$)/.test(arg)) return false;
    if (['--quiet', '--no-error-on-unmatched-pattern', '--no-warn-ignored'].includes(arg)) continue;
    if (arg === '--max-warnings') {
      if (!/^-?[0-9]+$/.test(args[++index] ?? '')) return false;
      continue;
    }
    if (arg === '--ext') {
      if (!/^\.[A-Za-z0-9]+(?:,\.[A-Za-z0-9]+)*$/.test(args[++index] ?? '')) return false;
      continue;
    }
    if (arg === '-c' || arg === '--config') {
      if (!isSafeRelativeToolPath(args[++index] ?? '')) return false;
      continue;
    }
    if (arg.startsWith('-') || !isSafeRelativeToolPath(arg)) return false;
  }
  return args.length > 0;
}

function safeTscArgs(args: readonly string[]): boolean {
  if (!args.includes('--noEmit')) return false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (/^(?:--outDir|--outFile|--declarationDir|--tsBuildInfoFile|--generateTrace|--build|-b)(?:=|$)/.test(arg)) return false;
    if (['--noEmit', '--pretty', '--skipLibCheck', '--strict'].includes(arg)) continue;
    if (arg === '-p' || arg === '--project') {
      if (!isSafeRelativeToolPath(args[++index] ?? '')) return false;
      continue;
    }
    return false;
  }
  return true;
}

function safeGradleTestArgs(args: readonly string[]): boolean {
  let hasTest = false;
  for (const arg of args) {
    if (arg === 'test' || /^:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*:test$/.test(arg)) hasTest = true;
    else if (!['--no-daemon', '--stacktrace', '--info'].includes(arg) && !/^--warning-mode=(?:all|fail|summary|none)$/.test(arg)) return false;
  }
  return hasTest;
}

function isSafeRelativeToolPath(value: string): boolean {
  return Boolean(value) && !value.startsWith('-') && !value.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(value)
    && !/(^|[\\/])\.\.($|[\\/])/.test(value) && !/[\u0000\r\n]/.test(value);
}

function deriveRiskRequirements(context: CollectedContext, analysis: ChangeAnalysis): readonly RiskRequirement[] {
  const semanticText = [
    ...context.changedPaths,
    context.diffText,
    context.requirementText ?? '',
    analysis.summary,
    ...analysis.riskReasons,
    ...analysis.impactedApis,
    ...analysis.impactedPages,
    ...analysis.impactedJourneys,
  ].join('\n').toLowerCase();
  const signals = ['recall_channels', 'dense', 'bm25', 'rrf'].filter((term) => semanticText.includes(term));
  if (signals.length >= 2 && (signals.includes('recall_channels') || signals.includes('rrf'))) return RECALL_REQUIREMENTS;
  if (analysis.riskLevel !== 'high') return [];
  return [{
    id: 'generic-high-risk',
    text: 'Provide at least one dedicated high-risk executable check with machine evidence for the detected change.',
    matches: (item, trusted) => item.risk.level === 'high' && isExecutableItem(item, trusted),
  }];
}

function validateCandidateSemantics(
  candidate: TestPlan,
  requirements: readonly RiskRequirement[],
  browserMock: 'allow' | 'deny',
  trustedBrowserBaseUrl: string | undefined,
): void {
  const issues: string[] = [];
  if (candidate.items.some((item) => /^M-00[1-6]$/.test(item.id))) issues.push('items.id: demo-only IDs are forbidden');
  if (browserMock === 'deny' && candidate.items.some((item) => item.action.kind === 'browser' && item.action.routeMocks.length > 0)) {
    issues.push('items.action.routeMocks: browser mocks are denied by policy');
  }
  if (candidate.items.some((item) => item.action.kind !== 'native' && item.comparison !== 'head-only')) {
    issues.push('items.comparison: feature HTTP/browser/mock actions must be head-only');
  }
  for (const item of candidate.items) {
    if (item.action.kind === 'browser' && !isTrustedBrowserBaseUrl(item.action.baseUrl, trustedBrowserBaseUrl)) {
      issues.push(`items.${item.id}.action.baseUrl: browser base URL is not a trusted runtime origin`);
    }
  }
  for (const id of missingRequirementIds(candidate.items, requirements, trustedBrowserBaseUrl)) {
    issues.push(`requirements.${id}: executable high-risk coverage is missing`);
  }
  if (issues.length > 0) throw new CandidateValidationError(issues, candidate);
}

function missingRequirementIds(
  items: readonly TestPlanItem[],
  requirements: readonly RiskRequirement[],
  trustedBrowserBaseUrl: string | undefined,
): string[] {
  const used = new Set<number>();
  const missing: string[] = [];
  for (const requirement of requirements) {
    const index = items.findIndex((item, itemIndex) => !used.has(itemIndex) && requirement.matches(item, trustedBrowserBaseUrl));
    if (index < 0) missing.push(requirement.id);
    else used.add(index);
  }
  return missing;
}

function isExecutableItem(item: TestPlanItem, trustedBrowserBaseUrl: string | undefined): boolean {
  if (item.evidence.length === 0) return false;
  switch (item.action.kind) {
    case 'native':
      return item.evidence.some((entry) => ['native-exit', 'process-exit'].includes(evidenceKind(entry)));
    case 'http':
      return item.action.assertions.length > 0
        && item.evidence.some((entry) => ['http-status', 'http-json', 'http-response'].includes(evidenceKind(entry)));
    case 'browser':
      return isTrustedBrowserBaseUrl(item.action.baseUrl, trustedBrowserBaseUrl)
        && item.action.steps.some((step) => step.op.startsWith('assert'))
        && item.evidence.some((entry) => evidenceKind(entry).startsWith('browser-'));
    case 'mock':
      return item.evidence.some((entry) => evidenceKind(entry).startsWith('mock-'));
  }
}

function normalizeTrustedBrowserBaseUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Trusted browser base URL must be an absolute HTTP(S) URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Trusted browser base URL must be a credential-free HTTP(S) URL.');
  }
  return url.href.replace(/\/$/, '');
}

function isTrustedBrowserBaseUrl(candidate: string, trusted: string | undefined): boolean {
  if (!trusted) return false;
  try { return normalizeTrustedBrowserBaseUrl(candidate) === trusted; } catch { return false; }
}

function hasUntrustedBrowserCandidate(candidate: TestPlan | undefined, trusted: string | undefined): boolean {
  return Boolean(candidate?.items.some((item) => item.action.kind === 'browser'
    && !isTrustedBrowserBaseUrl(item.action.baseUrl, trusted)));
}

async function buildPlanningPrompt(
  input: PlanGenericTestsInput,
  baseline: readonly TestPlanItem[],
  requirements: readonly RiskRequirement[],
  trustedBrowserBaseUrl: string | undefined,
  sanitizer: ReturnType<typeof createDiagnosticSanitizer>,
): Promise<{ systemPrompt: string; userPrompt: string }> {
  let promptTemplate: string;
  try {
    promptTemplate = await readFile(new URL('../../prompts/test-planning.md', import.meta.url), 'utf8');
  } catch {
    promptTemplate = 'You are an AI test officer. Return only a safe TestPlan JSON object.';
  }
  const systemPrompt = clipUtf8(sanitizer.sanitize(promptTemplate), 12 * 1024);
  const payload = {
    policy: {
      browserMock: input.browserMock,
      trustedBrowserBaseUrl: trustedBrowserBaseUrl ?? null,
      sourceMutation: 'forbidden', shell: 'forbidden', commit: 'forbidden', push: 'forbidden',
      runtimeAdditions: PLANNER_PROMPT_LIMITS.runtimeAdditions,
    },
    checkout: sanitizeSource(input.context.source, sanitizer),
    changedPaths: boundedStrings(input.context.changedPaths, PLANNER_PROMPT_LIMITS.changedPaths, sanitizer),
    diffClips: clipText(input.context.diffText, PLANNER_PROMPT_LIMITS.diffCharacters, sanitizer),
    requirementText: clipText(input.context.requirementText ?? '', PLANNER_PROMPT_LIMITS.requirementCharacters, sanitizer),
    repositoryScan: sanitizeScan(input.scan, sanitizer),
    changeAnalysis: sanitizeAnalysis(input.changeAnalysis, sanitizer),
    riskHints: deriveGenericRiskHints(input.context),
    highRiskRequirements: requirements.map(({ id, text }) => ({ id, text })),
    deterministicBaseline: sanitizeBaseline(baseline, sanitizer),
    outputContract: TEST_PLAN_JSON_SCHEMA,
  };
  const promptBudget = Math.max(1, PLANNER_PROMPT_LIMITS.totalBytes - Buffer.byteLength(systemPrompt, 'utf8'));
  return {
    systemPrompt,
    userPrompt: serializeBoundedPlanningPayload(payload, promptBudget),
  };
}

function serializeBoundedPlanningPayload(
  payload: PlanningPromptPayload,
  maximumBytes: number,
): string {
  const full = stringifyCanonicalJson(payload);
  if (Buffer.byteLength(full, 'utf8') <= maximumBytes) return full;

  const compactBaseline = payload.deterministicBaseline.map((item) => item.action.kind === 'native' ? {
    id: item.id,
    title: clipUtf8(item.title, 96),
    comparison: item.comparison,
    oracle: clipUtf8(item.oracle, 128),
    action: {
      kind: 'native' as const,
      command: {
        bin: clipUtf8(item.action.command.bin, 64),
        args: item.action.command.args.slice(0, 2).map((arg) => clipUtf8(arg, 96)),
        cwd: clipUtf8(item.action.command.cwd, 128),
      },
      expectedExitCode: item.action.expectedExitCode,
    },
  } : { id: item.id, title: clipUtf8(item.title, 96), comparison: item.comparison });
  const compact = {
    ...payload,
    contextTruncated: true,
    changedPaths: payload.changedPaths.slice(0, 16).map((path) => clipUtf8(path, 256)),
    diffClips: clipUtf8(payload.diffClips, 4_096),
    requirementText: clipUtf8(payload.requirementText, 2_048),
    repositoryScan: {
      ...payload.repositoryScan,
      rootDir: clipUtf8(payload.repositoryScan.rootDir, 256),
      components: payload.repositoryScan.components.slice(0, 4).map((component) => ({
        ...component, id: clipUtf8(component.id, 96), root: clipUtf8(component.root, 192), runtime: clipUtf8(component.runtime, 96),
      })),
      commands: payload.repositoryScan.commands.slice(0, 8).map((command) => ({
        ...command,
        bin: clipUtf8(command.bin, 64), cwd: clipUtf8(command.cwd, 128), source: clipUtf8(command.source, 128),
        args: command.args.slice(0, 2).map((arg) => clipUtf8(arg, 96)),
      })),
      relevantFiles: payload.repositoryScan.relevantFiles.slice(0, 8).map((path) => clipUtf8(path, 192)),
      gaps: payload.repositoryScan.gaps.slice(0, 8).map((gap) => ({ code: clipUtf8(gap.code, 96), detail: clipUtf8(gap.detail, 192) })),
    },
    changeAnalysis: {
      ...payload.changeAnalysis,
      summary: clipUtf8(payload.changeAnalysis.summary, 1_024),
      changedFiles: payload.changeAnalysis.changedFiles.slice(0, 8).map((file) => ({
        ...file, path: clipUtf8(file.path, 192), reason: clipUtf8(file.reason, 192),
      })),
      impactedApis: payload.changeAnalysis.impactedApis.slice(0, 8).map((value) => clipUtf8(value, 192)),
      impactedPages: payload.changeAnalysis.impactedPages.slice(0, 8).map((value) => clipUtf8(value, 192)),
      impactedJourneys: payload.changeAnalysis.impactedJourneys.slice(0, 8).map((value) => clipUtf8(value, 192)),
      riskReasons: payload.changeAnalysis.riskReasons.slice(0, 8).map((value) => clipUtf8(value, 192)),
    },
    deterministicBaseline: compactBaseline,
  };
  const compactJson = stringifyCanonicalJson(compact);
  if (Buffer.byteLength(compactJson, 'utf8') <= maximumBytes) return compactJson;

  const minimal = stringifyCanonicalJson({
    policy: payload.policy,
    checkout: payload.checkout,
    contextTruncated: true,
    diffClips: clipUtf8(payload.diffClips, 1_024),
    highRiskRequirements: payload.highRiskRequirements,
    riskHints: payload.riskHints,
    deterministicBaseline: compactBaseline.map((item) => ({ id: item.id, comparison: item.comparison, action: item.action })),
    outputContract: payload.outputContract,
  });
  if (Buffer.byteLength(minimal, 'utf8') > maximumBytes) {
    throw new Error('Bounded test-planning prompt could not fit the configured byte budget.');
  }
  return minimal;
}

function deriveGenericRiskHints(context: CollectedContext): string[] {
  const paths = context.changedPaths.map((path) => path.toLowerCase());
  const text = `${context.diffText}\n${context.requirementText ?? ''}`.toLowerCase();
  const hints: string[] = [];
  if (paths.some((path) => /\.(?:vue|tsx|jsx)$/.test(path))) {
    hints.push('Changed UI component: verify UI state transitions, interaction constraints, and visible summaries.');
  }
  if (paths.some((path) => /(?:^|\/)(?:api|http|client|request)(?:\/|\.|-)/.test(path))
    || /\b(?:fetch|axios|request payload|recall_channels)\b/.test(text)) {
    hints.push('Changed HTTP boundary: verify request payload shape, compatibility mapping, and response-driven UI behavior.');
  }
  if (paths.some((path) => /(?:^|\/)(?:types?|interfaces?)(?:\/|\.|-)/.test(path) || /\.d\.ts$/.test(path))) {
    hints.push('Changed type contract: verify runtime payload compatibility and every declared state variant.');
  }
  return hints.sort(compareCodeUnits);
}

function sanitizeBaseline(
  baseline: readonly TestPlanItem[],
  sanitizer: ReturnType<typeof createDiagnosticSanitizer>,
): TestPlanItem[] {
  return baseline.map((item) => {
    if (item.action.kind !== 'native') return item;
    return {
      ...item,
      title: clipText(item.title, 512, sanitizer),
      risk: { ...item.risk, reason: clipText(item.risk.reason, 4_096, sanitizer) },
      source: clipText(item.source, 4_096, sanitizer),
      oracle: clipText(item.oracle, 8_192, sanitizer),
      action: {
        ...item.action,
        command: {
          ...item.action.command,
          bin: clipText(item.action.command.bin, 256, sanitizer),
          args: item.action.command.args.map((arg) => clipText(arg, 4_096, sanitizer)),
          cwd: clipText(item.action.command.cwd, 4_096, sanitizer),
          envKeys: item.action.command.envKeys.map((key) => clipText(key, 128, sanitizer)),
        },
      },
    };
  });
}

function sanitizeSource(source: CollectedContext['source'], sanitizer: ReturnType<typeof createDiagnosticSanitizer>) {
  if (!source) return null;
  return {
    type: source.type,
    ...(source.url ? { url: clipText(source.url, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    ...(source.title ? { title: clipText(source.title, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    ...(source.repoRoot ? { repoRoot: clipText(source.repoRoot, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    ...(source.prNumber !== undefined ? { prNumber: source.prNumber } : {}),
    ...(source.mrNumber !== undefined ? { mrNumber: source.mrNumber } : {}),
    ...(source.baseRef ? { baseRef: clipText(source.baseRef, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    ...(source.baseSha ? { baseSha: clipText(source.baseSha, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    ...(source.headRef ? { headRef: clipText(source.headRef, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    ...(source.headSha ? { headSha: clipText(source.headSha, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
  };
}

function sanitizeScan(scan: RepositoryScan, sanitizer: ReturnType<typeof createDiagnosticSanitizer>) {
  return {
    rootDir: clipText(scan.rootDir, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
    ...(scan.packageManager ? { packageManager: scan.packageManager } : {}),
    components: [...scan.components].sort(compareComponents).slice(0, PLANNER_PROMPT_LIMITS.components).map((component) => ({
      id: clipText(component.id, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
      root: clipText(component.root, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
      role: component.role,
      runtime: clipText(component.runtime, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
      ...(component.framework ? { framework: clipText(component.framework, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    })),
    commands: [...scan.commands].sort(compareCommands).slice(0, PLANNER_PROMPT_LIMITS.commands).map((command) => ({
      name: command.name,
      bin: clipText(command.bin, 256, sanitizer),
      args: boundedStrings(command.args, 128, sanitizer),
      cwd: clipText(command.cwd, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
      source: clipText(command.source, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
    })),
    entrypoints: {
      ...(scan.entrypoints.web ? { web: clipText(scan.entrypoints.web, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
      ...(scan.entrypoints.api ? { api: clipText(scan.entrypoints.api, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer) } : {}),
    },
    relevantFiles: boundedStrings(scan.relevantFiles, PLANNER_PROMPT_LIMITS.relevantFiles, sanitizer),
    gaps: scan.gaps.slice(0, 40).map((gap) => ({
      code: clipText(gap.code, 256, sanitizer), detail: clipText(gap.detail, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
    })),
  };
}

function sanitizeAnalysis(analysis: ChangeAnalysis, sanitizer: ReturnType<typeof createDiagnosticSanitizer>) {
  return {
    summary: clipText(analysis.summary, 4_096, sanitizer),
    riskLevel: analysis.riskLevel,
    changedFiles: [...analysis.changedFiles].sort((a, b) => compareCodeUnits(a.path, b.path))
      .slice(0, PLANNER_PROMPT_LIMITS.analysisEntries)
      .map((file) => ({
        path: clipText(file.path, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
        changeType: file.changeType, role: file.role, risk: file.risk,
        reason: clipText(file.reason, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer),
      })),
    impactedApis: boundedStrings(analysis.impactedApis, PLANNER_PROMPT_LIMITS.analysisEntries, sanitizer),
    impactedPages: boundedStrings(analysis.impactedPages, PLANNER_PROMPT_LIMITS.analysisEntries, sanitizer),
    impactedJourneys: boundedStrings(analysis.impactedJourneys, PLANNER_PROMPT_LIMITS.analysisEntries, sanitizer),
    riskReasons: boundedStrings(analysis.riskReasons, PLANNER_PROMPT_LIMITS.analysisEntries, sanitizer),
  };
}

function buildRepairPrompt(
  failure: unknown,
  candidate: TestPlan | undefined,
  browserMock: 'allow' | 'deny',
  sanitizer: ReturnType<typeof createDiagnosticSanitizer>,
): string {
  const issues = failure instanceof CandidateValidationError
    ? failure.issues
    : failure instanceof z.ZodError
      ? failure.issues.map((issue) => {
        const expected = 'expected' in issue && typeof issue.expected === 'string' ? ` expected=${issue.expected}` : '';
        return `${issue.path.length ? `$.${issue.path.join('.')}` : '$'}: code=${issue.code}${expected}`;
      })
      : ['$: code=invalid_schema_or_canonical_test_plan'];
  let previous = '<unavailable: runtime rejected output before returning bounded structured data>';
  const prior = candidate ?? (failure instanceof CandidateValidationError ? failure.candidate : undefined);
  if (prior) {
    try {
      previous = clipUtf8(stringifyCanonicalJson(prior), PLANNER_PROMPT_LIMITS.repairCharacters);
    } catch {
      previous = '<unavailable: non-canonical prior output>';
    }
  }
  return clipUtf8(stringifyCanonicalJson({
    instruction: 'Repair once. Return only one complete TestPlan JSON object. Do not include prose.',
    browserMock,
    errors: issues.slice(0, PLANNER_PROMPT_LIMITS.repairIssues).map((issue) => clipText(issue, 512, sanitizer)),
    previousOutput: sanitizer.sanitize(previous),
    outputContract: TEST_PLAN_JSON_SCHEMA,
  }), PLANNER_PROMPT_LIMITS.totalBytes);
}

function isRepairableFailure(error: unknown): boolean {
  if (error instanceof CandidateValidationError || error instanceof z.ZodError) return true;
  return error instanceof Error && /schema|invalid\s+json|parse|zod|testplan|canonical/i.test(error.message);
}

function handleRuntimeFailure(
  runtime: AgentRuntime,
  baseline: readonly TestPlanItem[],
  baselineGaps: readonly TestPlan['gaps'][number][],
  requirements: readonly RiskRequirement[],
  riskLevel: ChangeAnalysis['riskLevel'],
  browserOriginMissing = false,
): TestPlan {
  if (runtime.required) throw new Error('Required agent runtime could not produce a valid test plan.');
  if (baseline.length === 0) throw new Error('No approved deterministic test command is available and the optional agent runtime failed.');
  const gaps: TestPlan['gaps'] = [
    ...baselineGaps,
    {
      code: 'agent-runtime-failed',
      detail: 'The optional agent runtime did not produce a valid bounded test plan; only deterministic repository checks remain.',
      severity: requirements.length > 0 || riskLevel === 'high' || browserOriginMissing ? 'blocking' : 'warning',
    },
  ];
  if (requirements.length > 0) gaps.push({
    code: 'high-risk-coverage-missing',
    detail: `Executable runtime coverage is missing for ${requirements.length} detected high-risk requirement(s).`,
    severity: 'blocking',
  });
  if (browserOriginMissing) gaps.push({
    code: 'trusted-browser-origin-missing',
    detail: 'Browser coverage was rejected because no matching trusted runtime base URL was supplied.',
    severity: 'blocking',
  });
  return TEST_PLAN_SCHEMA.parse({ version: 1, items: baseline, generatedArtifacts: [], gaps: deduplicateGaps(gaps) });
}

function mergePlans(
  baseline: readonly TestPlanItem[],
  baselineGaps: readonly TestPlan['gaps'][number][],
  runtimePlan: TestPlan,
  requirements: readonly RiskRequirement[],
  trustedBrowserBaseUrl: string | undefined,
  sanitizer: ReturnType<typeof createDiagnosticSanitizer>,
): TestPlan {
  const baselineSignatures = new Set(baseline.map(requirementSignature));
  const sorted = [...runtimePlan.items].sort(compareItems);
  const deduplicated: TestPlanItem[] = [];
  const signatures = new Set(baselineSignatures);
  for (const item of sorted) {
    const signature = requirementSignature(item);
    if (signatures.has(signature)) continue;
    signatures.add(signature);
    deduplicated.push(item);
  }
  const prioritized: TestPlanItem[] = [];
  const selected = new Set<TestPlanItem>();
  for (const requirement of requirements) {
    const match = deduplicated.find((item) => requirement.matches(item, trustedBrowserBaseUrl));
    if (match && !selected.has(match)) {
      selected.add(match);
      prioritized.push(match);
    }
  }
  for (const item of deduplicated) if (!selected.has(item)) prioritized.push(item);

  const ids = new Set(baseline.map((item) => item.id));
  const additions = prioritized.slice(0, PLANNER_PROMPT_LIMITS.runtimeAdditions).map((item) => {
    let id = item.id;
    let suffix = 2;
    while (ids.has(id)) id = withIdSuffix(item.id, suffix++);
    ids.add(id);
    return id === item.id ? item : { ...item, id };
  });
  const artifactPaths = new Set<string>();
  const generatedArtifacts = [...runtimePlan.generatedArtifacts]
    .sort((left, right) => compareCodeUnits(left.relativePath, right.relativePath))
    .filter((artifact) => {
      const key = artifact.relativePath.normalize('NFKC').toLowerCase();
      if (artifactPaths.has(key)) return false;
      artifactPaths.add(key);
      return true;
    })
    .slice(0, TEST_PLAN_LIMITS.generatedArtifacts);
  const runtimeGaps = runtimePlan.gaps.map((gap) => ({
    code: clipText(gap.code, 256, sanitizer),
    detail: clipText(gap.detail, 4_096, sanitizer),
    ...(gap.severity ? { severity: gap.severity } : {}),
  }));
  return {
    version: 1,
    items: [...baseline, ...additions].slice(0, TEST_PLAN_LIMITS.items),
    generatedArtifacts,
    gaps: deduplicateGaps([...baselineGaps, ...runtimeGaps]),
  };
}

function requirementSignature(item: TestPlanItem): string {
  return item.title.normalize('NFKC').toLocaleLowerCase('en-US')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function deduplicateGaps(gaps: readonly TestPlan['gaps'][number][]): TestPlan['gaps'] {
  const seen = new Set<string>();
  return gaps.filter((gap) => {
    const key = `${gap.code}\u0000${gap.detail}\u0000${gap.severity ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 100);
}

function boundedStrings(values: readonly string[], maximum: number, sanitizer: ReturnType<typeof createDiagnosticSanitizer>): string[] {
  return [...new Set(values)].sort(compareCodeUnits).slice(0, maximum)
    .map((value) => clipText(value, PLANNER_PROMPT_LIMITS.fieldCharacters, sanitizer));
}

function clipText(value: string, characters: number, sanitizer: ReturnType<typeof createDiagnosticSanitizer>): string {
  const clean = sanitizer.sanitize(value);
  return clean.length <= characters ? clean : `${clean.slice(0, Math.max(0, characters - 12))}…[truncated]`;
}

function clipUtf8(value: string, maximumBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maximumBytes) return value;
  const suffix = '…[truncated]';
  const budget = Math.max(0, maximumBytes - Buffer.byteLength(suffix, 'utf8'));
  return `${bytes.subarray(0, budget).toString('utf8').replace(/\uFFFD+$/u, '')}${suffix}`;
}

function slug(value: string): string {
  const normalized = value.normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  return normalized || 'ROOT';
}

function clipId(value: string): string {
  return value.slice(0, 64).replace(/-+$/g, '');
}

function withIdSuffix(value: string, suffix: number): string {
  const ending = `-${suffix}`;
  return `${value.slice(0, 64 - ending.length).replace(/-+$/g, '')}${ending}`;
}

function compareCommands(left: RepositoryScan['commands'][number], right: RepositoryScan['commands'][number]): number {
  return compareCodeUnits(`${left.name}\u0000${left.cwd}\u0000${left.bin}\u0000${left.args.join('\u0000')}`, `${right.name}\u0000${right.cwd}\u0000${right.bin}\u0000${right.args.join('\u0000')}`);
}

function compareComponents(left: RepositoryScan['components'][number], right: RepositoryScan['components'][number]): number {
  return compareCodeUnits(`${left.root}\u0000${left.id}`, `${right.root}\u0000${right.id}`);
}

function compareItems(left: TestPlanItem, right: TestPlanItem): number {
  return compareCodeUnits(`${requirementSignature(left)}\u0000${left.id}`, `${requirementSignature(right)}\u0000${right.id}`);
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
