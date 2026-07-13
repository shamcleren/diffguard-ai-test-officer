import type { ChangeAnalysis, EvidenceBundle, EvidenceItem, FailureAnalysisItem, TestMatrixItem } from '../types.js';
import { normalizeActionResult, type ActionResult } from '../executors/actionResult.js';
import type { GeneratedArtifact } from '../planners/testPlan.js';

export interface GenericEvidenceInput {
  results: readonly ActionResult[];
  matrix?: readonly TestMatrixItem[];
  generated?: readonly GeneratedArtifact[];
  testRunId?: string;
  changeSummary?: string;
}

export interface GenericEvidenceBundle extends EvidenceBundle {
  actionResults: ActionResult[];
  generatedPatch: string;
}

export function bundleEvidence(input: GenericEvidenceInput): GenericEvidenceBundle;
export function bundleEvidence(input: {
  testRunId: string;
  changeAnalysis: ChangeAnalysis;
  matrix: TestMatrixItem[];
  failureAnalysis?: FailureAnalysisItem[];
}): EvidenceBundle;
export function bundleEvidence(input: GenericEvidenceInput | {
  testRunId: string;
  changeAnalysis: ChangeAnalysis;
  matrix: TestMatrixItem[];
  failureAnalysis?: FailureAnalysisItem[];
}): EvidenceBundle | GenericEvidenceBundle {
  if ('results' in input) return bundleGenericEvidence(input);
  const evidence: EvidenceItem[] = input.matrix.map((item) => ({
    caseId: item.id,
    status: item.status,
    artifacts: buildArtifacts(item),
    notes: buildNotes(item),
  }));

  return {
    testRunId: input.testRunId,
    createdAt: new Date().toISOString(),
    changeSummary: input.changeAnalysis.summary,
    matrix: input.matrix,
    evidence,
    failureAnalysis: input.failureAnalysis,
  };
}

function bundleGenericEvidence(input: GenericEvidenceInput): GenericEvidenceBundle {
  const results = input.results.slice(0, 256).map((result) => normalizeActionResult(result) as ActionResult);
  const evidence: EvidenceItem[] = results.map((result) => ({
    caseId: result.id,
    status: result.status,
    artifacts: actionArtifacts(result),
    notes: [result.reason ?? `${result.id} completed with status=${result.status}`],
  }));
  return {
    testRunId: input.testRunId ?? `run-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    createdAt: new Date().toISOString(),
    changeSummary: redactText(input.changeSummary ?? ''),
    matrix: [...(input.matrix ?? [])],
    evidence,
    actionResults: results,
    generatedPatch: renderGeneratedPatch(input.generated ?? []),
  };
}

function actionArtifacts(result: ActionResult): EvidenceItem['artifacts'] {
  const files = result.evidence.files;
  const screenshotFiles = files?.filter((file) => file.kind === 'screenshot').map((file) => file.path);
  const traceFile = files?.find((file) => file.kind === 'trace')?.path;
  const videoFile = files?.find((file) => file.kind === 'video')?.path;
  return {
    ...(screenshotFiles && screenshotFiles.length > 0 ? { screenshots: screenshotFiles } : {}),
    ...(traceFile ? { playwrightTrace: traceFile } : {}),
    ...(videoFile ? { video: videoFile } : {}),
    ...(result.evidence.http ? { apiCalls: result.evidence.http as unknown as Record<string, unknown>[] } : {}),
    ...(result.evidence.requests ? { mockRequests: result.evidence.requests as unknown as Record<string, unknown>[] } : {}),
    ...(result.evidence.console ? { logs: result.evidence.console as unknown as Record<string, unknown>[] } : {}),
    ...(result.evidence.processes ? { processes: result.evidence.processes as unknown as EvidenceItem['artifacts']['processes'] } : {}),
    ...(result.evidence.files ? { files: result.evidence.files as unknown as Record<string, unknown>[] } : {}),
  };
}

function renderGeneratedPatch(generated: readonly GeneratedArtifact[]): string {
  const accepted = generated
    .filter((artifact) => artifact.purpose === 'test' || artifact.purpose === 'fixture' || artifact.purpose === 'mock')
    .slice(0, 20)
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return accepted.map((artifact) => {
    const path = safeGeneratedPath(artifact.relativePath);
    const content = redactText(artifact.content).replace(/\r\n/g, '\n');
    const lines = content.split('\n').map((line) => `+${line}`).join('\n');
    return `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${content.length === 0 ? 0 : content.split('\n').length} @@\n${lines}`;
  }).join('\n');
}

function safeGeneratedPath(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || normalized.split('/').some((segment) => !segment || segment === '.' || segment === '..' || /[\0\r\n]/.test(segment))) {
    return '[REDACTED_PATH]';
  }
  return normalized.slice(0, 4_096);
}

function redactText(value: unknown): string {
  let text = typeof value === 'string' ? value : String(value);
  text = text.replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, '$1[REDACTED]');
  text = text.replace(/(cookie\s*[:=]\s*)[^\n]+/gi, '$1[REDACTED]');
  text = text.replace(/((?:api[-_]?key|token|secret|password|credential)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
  return text.length <= 64 * 1024 ? text : `${text.slice(0, 64 * 1024 - 12)}…[truncated]`;
}

function buildArtifacts(item: TestMatrixItem): EvidenceItem['artifacts'] {
  const runtime = item.runtimeEvidence;
  const artifacts: EvidenceItem['artifacts'] = {
    apiCalls: runtime?.apiCalls,
    mockRequests: runtime?.mockRequests,
    logs: runtime?.logs,
    spans: runtime?.spans,
    files: runtime?.files,
    process: runtime?.process,
    processes: runtime?.processes,
  };

  const screenshotFiles = runtime?.files?.filter((file) => file.kind === 'screenshot').map((file) => file.path) ?? [];
  const traceFile = runtime?.files?.find((file) => file.kind === 'trace')?.path;
  const videoFile = runtime?.files?.find((file) => file.kind === 'video')?.path;

  if (screenshotFiles.length > 0) artifacts.screenshots = screenshotFiles;
  if (traceFile) artifacts.playwrightTrace = traceFile;
  if (videoFile) artifacts.video = videoFile;

  if (!artifacts.screenshots && item.evidenceRequired.includes('screenshot')) {
    artifacts.screenshots = [`artifacts/${item.id}-checkout.png`];
  }
  if (!artifacts.playwrightTrace && item.evidenceRequired.includes('playwright_trace')) {
    artifacts.playwrightTrace = `artifacts/${item.id}-trace.zip`;
  }
  if (!artifacts.apiCalls && item.evidenceRequired.includes('api_response')) {
    artifacts.apiCalls = [{ method: 'POST', url: '/api/orders/preview', note: 'execute 模式下由 API Executor 写入真实 response' }];
  }
  if (!artifacts.logs && item.evidenceRequired.includes('service_log')) {
    artifacts.logs = [{ service: 'demo-shop-backend', note: 'execute 模式下可按 x-ai-test-run-id 过滤日志' }];
  }
  if (!artifacts.mockRequests && item.evidenceRequired.includes('mock_request_log')) {
    artifacts.mockRequests = [{ dependency: 'payment-service', endpoint: '/payments/authorize' }];
  }
  if (!artifacts.spans && item.evidenceRequired.includes('trace_id')) {
    artifacts.spans = [{ traceId: 'pending-or-dry-run-trace-id', spanName: 'OrderController.preview' }];
  }
  if (!artifacts.process && item.evidenceRequired.includes('process_log')) {
    artifacts.process = {
      command: 'project-native test command',
      exitCode: -1,
      stdoutTail: 'pending: no generic static executor configured',
    };
  }

  return artifacts;
}

function buildNotes(item: TestMatrixItem): string[] {
  const notes: string[] = [];
  if (item.failureReason) notes.push(item.failureReason);
  if (item.failureCategory) notes.push(`failureCategory=${item.failureCategory}`);
  if (item.fixSuggestion) notes.push(`fixSuggestion=${item.fixSuggestion}`);
  if (notes.length === 0) notes.push(`${item.id} completed with status=${item.status}`);
  return notes;
}
