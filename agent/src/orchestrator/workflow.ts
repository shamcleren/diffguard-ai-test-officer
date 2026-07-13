import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { WorkflowInput, WorkflowResult, Decision, TestMatrixItem, TestStatus } from '../types.js';
import type { DeployContract } from '../types.js';
import { collectContext } from '../collectors/contextCollector.js';
import { detectProject } from '../detectors/projectDetector.js';
import { resolveDeployContract } from '../planners/deployContractResolver.js';
import { scanRepository, type RepositoryScan } from '../scanners/repositoryScanner.js';
import { analyzeChange } from '../analyzers/changeAnalyzer.js';
import { analyzeFailures } from '../analyzers/failureAnalyzer.js';
import { planMockDependencies } from '../planners/mockDependencyPlanner.js';
import { planTestMatrix } from '../planners/testMatrixPlanner.js';
import { provisionEnvironment } from '../executors/environmentProvisioner.js';
import { executeMatrix } from '../executors/matrixExecutor.js';
import { bundleEvidence } from '../reporters/evidenceBundler.js';
import { generateHtmlReport, generateReport } from '../reporters/reportGenerator.js';
import { loadLlmConfig } from '../llm/config.js';
import { createJsonLlmClient } from '../llm/factory.js';
import { evaluateQualityGate } from './qualityGate.js';
import { WorkspaceManager, type WorkspaceHandle } from '../workspace/workspaceManager.js';
import { createCommandRunner } from '../workspace/commandRunner.js';
import { loadRuntimeConfig } from '../runtime/runtimeConfig.js';
import { createAgentRuntime } from '../runtime/runtimeFactory.js';
import type { AgentRuntime, AgentEvent } from '../runtime/agentRuntime.js';
import { planGenericTests } from '../planners/genericTestPlanPlanner.js';
import { validateTestPlan } from '../planners/testPlanValidator.js';
import type { TestPlan, TestPlanItem } from '../planners/testPlan.js';
import { materializeArtifacts } from '../executors/artifactMaterializer.js';
import {
  DockerSandboxedCommandExecutor,
  NativeActionRunner,
  UnsupportedSandboxedCommandExecutor,
  type SandboxedCommandExecutor,
  type TrustedEnvResolver,
} from '../executors/nativeActionRunner.js';
import { GitWorktreeExecutionSandboxProvider } from '../executors/executionSandbox.js';
import { HttpActionRunner } from '../executors/httpActionRunner.js';
import { MockActionRunner } from '../executors/mockActionRunner.js';
import { RunnerRegistry, type ExecutionContext } from '../executors/runnerRegistry.js';
import { UndiciSafeHttpTransport } from '../executors/safeHttpTransport.js';
import type { ActionResult } from '../executors/actionResult.js';
import { generateJUnit } from '../reporters/junitReporter.js';

export interface WorkflowDependencies {
  collectContext?: typeof collectContext;
  workspaceManager?: Pick<WorkspaceManager, 'prepare'>;
  scanRepository?: typeof scanRepository;
  resolveDeployContract?: typeof resolveDeployContract;
  analyzeChange?: typeof analyzeChange;
  createRuntime?: (config: Awaited<ReturnType<typeof loadRuntimeConfig>>, input: WorkflowInput, workspace: WorkspaceHandle) => AgentRuntime;
  planGenericTests?: typeof planGenericTests;
  validateTestPlan?: typeof validateTestPlan;
  materializeArtifacts?: typeof materializeArtifacts;
  runnerRegistry?: RunnerRegistry;
  executeGeneric?: (items: readonly TestPlanItem[], context: ExecutionContext) => Promise<readonly ActionResult[]>;
}

export async function runWorkflow(input: WorkflowInput, dependencies: WorkflowDependencies = {}): Promise<WorkflowResult> {
  if (input.contractPath === 'auto' || Boolean(input.prUrl)) {
    return runGenericWorkflow(input, dependencies);
  }
  return runLegacyWorkflow(input);
}

async function runLegacyWorkflow(input: WorkflowInput): Promise<WorkflowResult> {
  const testRunId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await mkdir(input.outDir, { recursive: true });
  const llm = createJsonLlmClient(await loadLlmConfig({ mode: input.llmMode }));

  const context = await collectContext(input);
  const projectDetection = detectProject(context);
  const contract = await resolveDeployContract(input.contractPath);
  const changeAnalysis = await analyzeChange(context, llm);
  const mockPlan = planMockDependencies(contract, changeAnalysis);
  const matrix = await planTestMatrix({ context, contract, changeAnalysis, mockPlan, llm });

  await provisionEnvironment({ contract, mode: input.mode, testRunId });
  const executedMatrix = await executeMatrix({ matrix, contract, context, mode: input.mode, testRunId });
  const failureAnalysis = await analyzeFailures(executedMatrix, llm);
  const bundle = bundleEvidence({ testRunId, changeAnalysis, matrix: executedMatrix, failureAnalysis });

  const detectionPath = join(input.outDir, 'project-detection.json');
  const matrixPath = join(input.outDir, 'test-matrix.json');
  const evidencePath = join(input.outDir, 'evidence-bundle.json');
  const failurePath = join(input.outDir, 'failure-analysis.json');
  const qualityGatePath = join(input.outDir, 'quality-gate.json');
  const reportPath = join(input.outDir, 'report.md');
  const htmlReportPath = join(input.outDir, 'report.html');

  await writeFile(detectionPath, JSON.stringify(projectDetection, null, 2));
  await writeFile(matrixPath, JSON.stringify(executedMatrix, null, 2));
  await writeFile(evidencePath, JSON.stringify(bundle, null, 2));
  await writeFile(failurePath, JSON.stringify(failureAnalysis, null, 2));

  const qualityGate = evaluateQualityGate({ matrix: executedMatrix, changeAnalysis, projectDetection, context, contract });
  await writeFile(qualityGatePath, JSON.stringify(qualityGate, null, 2));

  const decision = qualityGate.decision;
  const reportInput = {
    decision,
    context,
    contract,
    changeAnalysis,
    matrix: executedMatrix,
    evidence: bundle,
    projectDetection,
    verificationGaps: qualityGate.gaps,
    decisionReasons: qualityGate.reasons,
  };
  const report = generateReport(reportInput);
  const htmlReport = generateHtmlReport(reportInput);
  await writeFile(reportPath, report);
  await writeFile(htmlReportPath, htmlReport);

  return { decision, reportPath, htmlReportPath, evidencePath };
}

async function runGenericWorkflow(input: WorkflowInput, dependencies: WorkflowDependencies): Promise<WorkflowResult> {
  const testRunId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const outDir = resolve(input.outDir);
  await mkdir(outDir, { recursive: true });
  const collect = dependencies.collectContext ?? collectContext;
  const context = await collect(input);
  const manager = dependencies.workspaceManager ?? new WorkspaceManager({ cwd: input.repoRoot ?? process.cwd() });
  const workspace = await manager.prepare(context, testRunId);
  let runtime: AgentRuntime | undefined;
  let primaryError: unknown;
  let scan: RepositoryScan | undefined;
  let contract: Awaited<ReturnType<typeof resolveDeployContract>> | undefined;
  let change: Awaited<ReturnType<typeof analyzeChange>> | undefined;
  const runtimeEvents: AgentEvent[] = [];
  try {
    scan = await (dependencies.scanRepository ?? scanRepository)({ rootDir: workspace.headDir, changedPaths: context.changedPaths });
    contract = await (dependencies.resolveDeployContract ?? resolveDeployContract)(input.contractPath, scan);
    const llmConfig = await loadLlmConfig({ mode: input.llmMode, cwd: workspace.headDir });
    const llm = createJsonLlmClient(llmConfig);
    const runtimeConfig = await loadRuntimeConfig({ mode: input.runtimeMode ?? 'auto', cwd: workspace.headDir, env: process.env });
    runtime = dependencies.createRuntime
      ? dependencies.createRuntime(runtimeConfig, input, workspace)
      : createAgentRuntime(runtimeConfig, { llmConfig, llmClient: llm, diagnosticEnv: process.env });
    const planningRuntime = captureRuntimeEvents(runtime, runtimeEvents);
    change = await (dependencies.analyzeChange ?? analyzeChange)(context, llm);
    const plan = await (dependencies.planGenericTests ?? planGenericTests)({
      context,
      scan,
      changeAnalysis: change,
      runtime: planningRuntime,
      browserMock: input.browserMock,
      webBaseUrl: contract.entrypoints.web?.baseUrl,
      workspace,
      evidencePaths: scan.relevantFiles,
    });
    const allowedOrigins = collectAllowedOrigins(contract);
    const planForValidation = workspace.baseDir ? plan : downgradeBaseHeadPlan(plan);
    const validatedBase = (dependencies.validateTestPlan ?? validateTestPlan)(planForValidation, {
      scan,
      ...(workspace.baseDir ? { baseRoot: workspace.baseDir } : {}),
      headRoot: workspace.headDir,
      browserMocks: input.browserMock,
      allowedEnvKeys: ['CI', 'HOME', 'LANG', 'NODE_ENV', 'PATH', 'TMPDIR'],
      allowedOrigins,
      allowPrivateNetworkOrigins: true,
    });
    const validated = addGeneratedExecutionGap(validatedBase);
    const materialized = await (dependencies.materializeArtifacts ?? materializeArtifacts)(validated.generatedArtifacts, workspace);
    const evidenceRoot = join(outDir, 'artifacts');
    await mkdir(evidenceRoot, { recursive: true });
    const executionContext = createExecutionContext(workspace, evidenceRoot, allowedOrigins);
    const results = input.mode === 'dry-run'
      ? validated.items.map((item) => dryRunActionResult(item))
      : await executeGenericItems(validated.items, executionContext, dependencies);
    const matrix = toMatrix(validated, results);
    const bundle = bundleEvidence({ results, matrix, generated: validated.generatedArtifacts, testRunId, changeSummary: change.summary });
    const gate = evaluateQualityGate({
      plan: validated,
      results,
      gaps: [
        ...validated.gaps.map((gap) => ({ id: `plan-${gap.code}`, severity: gap.severity ?? 'blocking' as const, title: 'TestPlan 验证缺口', detail: gap.detail })),
        ...scan.gaps.map((gap) => ({ id: `scan-${gap.code}`, severity: 'blocking' as const, title: 'Repository 扫描缺口', detail: gap.detail })),
        ...(contract.verificationGaps ?? []).map((gap) => ({ id: `contract-${gap.code}`, severity: 'blocking' as const, title: '部署契约验证缺口', detail: gap.detail })),
      ],
    });
    const artifacts = await writeGenericArtifacts({
      outDir,
      testRunId,
      context,
      workspace,
      scan,
      contract,
      change,
      plan: validated,
      results,
      matrix,
      bundle,
      gate,
      materialized,
      runtimeEvents: boundRuntimeEvents(runtimeEvents),
      runtimeMetadata: { kind: runtime.kind, required: runtime.required },
    });
    const safeMatrix = redactStructured(matrix) as TestMatrixItem[];
    const safeEvidence = redactStructured(bundle) as typeof bundle;
    const reportInput = {
      decision: gate.decision,
      context: redactStructured(context) as typeof context,
      contract: projectContractForArtifacts(contract),
      changeAnalysis: redactStructured(change) as typeof change,
      matrix: safeMatrix,
      evidence: safeEvidence,
      projectDetection: detectProject(context),
      verificationGaps: gate.gaps,
      decisionReasons: gate.reasons,
      artifactPaths: artifacts,
    };
    await writeFile(artifacts.reportPath!, generateReport(reportInput));
    await writeFile(artifacts.htmlReportPath!, generateHtmlReport(reportInput));
    return { decision: gate.decision, reportPath: artifacts.reportPath!, htmlReportPath: artifacts.htmlReportPath!, evidencePath: artifacts.evidencePath!, artifactPaths: artifacts };
  } catch (error) {
    primaryError = error;
    if (runtime && scan && contract && change) {
      try {
        await writeGenericFailureArtifacts({
          outDir,
          testRunId,
          context,
          workspace,
          scan,
          contract,
          change,
          runtime,
          runtimeEvents: boundRuntimeEvents(runtimeEvents),
          error,
        });
      } catch {
        // Preserve the original required-runtime failure; failure artifact
        // generation is best-effort and must not mask the primary error.
      }
    }
    throw error;
  } finally {
    const cleanupFailures: Error[] = [];
    try {
      await runtime?.dispose();
    } catch (error) {
      cleanupFailures.push(error instanceof Error ? error : new Error('Agent runtime disposal failed.', { cause: error }));
    }
    try {
      await workspace.cleanup();
    } catch (error) {
      cleanupFailures.push(error instanceof Error ? error : new Error('Execution workspace cleanup failed.', { cause: error }));
    }
    if (cleanupFailures.length > 0) {
      const errors = primaryError === undefined ? cleanupFailures : [primaryError, ...cleanupFailures];
      throw new AggregateError(errors, 'Workflow cleanup failed after a workflow error or successful run.');
    }
  }
}

function downgradeBaseHeadPlan(plan: TestPlan): TestPlan {
  const items = plan.items.map((item) => item.comparison === 'base-head' ? { ...item, comparison: 'head-only' as const } : item);
  const hadBaseHead = plan.items.some((item) => item.comparison === 'base-head');
  return hadBaseHead
    ? { ...plan, items, gaps: [...plan.gaps, { code: 'base-revision-unavailable', detail: 'Local workspace has no verified base revision; base/head comparison was not executed.', severity: 'warning' }] }
    : plan;
}

function addGeneratedExecutionGap(plan: TestPlan): TestPlan {
  if (plan.generatedArtifacts.length === 0 || !plan.items.some((item) => item.risk.level === 'high')) return plan;
  const commandPaths = plan.items.flatMap((item) => item.action.kind === 'native' ? item.action.command.args : []);
  const explicitlyMapped = plan.generatedArtifacts.some((artifact) => commandPaths.some((path) => normalizeGeneratedReference(path) === normalizeGeneratedReference(artifact.relativePath)));
  if (explicitlyMapped) return plan;
  return {
    ...plan,
    gaps: [...plan.gaps, {
      code: 'generated-tests-not-executed',
      detail: 'Generated tests are materialized for patch/evidence review only; no validated action mapped them into an execution command.',
      severity: 'blocking',
    }],
  };
}

function normalizeGeneratedReference(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function redactStructured<T>(value: T): T {
  const seen = new WeakSet<object>();
  const visit = (current: unknown, key?: string): unknown => {
    if (typeof current === 'string') return redactDiagnostic(current);
    if (current === null || typeof current !== 'object') return current;
    if (seen.has(current)) return '[REDACTED_CYCLE]';
    seen.add(current);
    if (key && /authorization|cookie|token|secret|password|credential|api[-_]?key/i.test(key)) return '[REDACTED]';
    if (Array.isArray(current)) return current.slice(0, 512).map((entry) => visit(entry));
    return Object.fromEntries(Object.entries(current).slice(0, 512).map(([entryKey, entry]) => [entryKey, visit(entry, entryKey)]));
  };
  return visit(value) as T;
}

function redactDiagnostic(value: string): string {
  let text = value.replace(/(https?:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@');
  text = text.replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, '$1[REDACTED]');
  text = text.replace(/(cookie\s*[:=]\s*)[^\n]+/gi, '$1[REDACTED]');
  text = text.replace(/((?:api[-_]?key|token|secret|password|credential)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
  return text.length <= 64 * 1024 ? text : `${text.slice(0, 64 * 1024 - 12)}…[truncated]`;
}

/**
 * Keep generated artifacts useful for review without serializing the deploy
 * contract itself.  The contract may contain arbitrary project-specific
 * fields (including observability credentials), so only this allow-listed
 * summary is persisted or passed to report rendering.
 */
function projectContractForArtifacts(contract: DeployContract): DeployContract {
  const detection = contract.project?.detection;
  const projected: DeployContract = {
    app: { name: redactDiagnostic(contract.app.name), repoRoot: '[REDACTED]' },
    deploy: { type: redactDiagnostic(contract.deploy.type) },
    entrypoints: {},
  };
  const apiOrigin = safeUrlOrigin(contract.entrypoints.api?.baseUrl);
  const webOrigin = safeUrlOrigin(contract.entrypoints.web?.baseUrl);
  const healthOrigin = safeUrlOrigin(contract.healthCheck?.url);
  if (apiOrigin) projected.entrypoints.api = { baseUrl: apiOrigin };
  if (webOrigin) projected.entrypoints.web = { baseUrl: webOrigin };
  if (healthOrigin && contract.healthCheck) {
    projected.healthCheck = { url: healthOrigin, timeoutSeconds: contract.healthCheck.timeoutSeconds };
  }
  if (detection) {
    projected.project = {
      detection: {
        ...(detection.enabled !== undefined ? { enabled: detection.enabled } : {}),
        ...(detection.confidenceThreshold !== undefined ? { confidenceThreshold: detection.confidenceThreshold } : {}),
        ...(detection.packageManager ? { packageManager: detection.packageManager } : {}),
        ...(detection.components ? {
          components: detection.components.slice(0, 64).map((component) => ({
            id: redactDiagnostic(component.id), root: redactDiagnostic(component.root), role: component.role,
            runtime: redactDiagnostic(component.runtime), ...(component.framework ? { framework: redactDiagnostic(component.framework) } : {}),
          })),
        } : {}),
        ...(detection.commands ? {
          commands: detection.commands.slice(0, 64).map((command) => ({
            name: command.name, bin: redactDiagnostic(command.bin), args: [], cwd: redactDiagnostic(command.cwd), source: redactDiagnostic(command.source),
          })),
        } : {}),
        ...(detection.relevantFiles ? { relevantFiles: detection.relevantFiles.slice(0, 128).map((file) => redactDiagnostic(file)) } : {}),
      },
    };
  }
  if (contract.verificationGaps) {
    projected.verificationGaps = contract.verificationGaps.slice(0, 100).map((gap) => ({
      code: redactDiagnostic(gap.code), detail: redactDiagnostic(gap.detail),
    }));
  }
  if (contract.observability) {
    projected.observability = {
      ...(contract.observability.enabled !== undefined ? { enabled: contract.observability.enabled } : {}),
      ...(contract.observability.propagationHeaders ? {
        propagationHeaders: contract.observability.propagationHeaders.slice(0, 64).map((header) => redactDiagnostic(header)),
      } : {}),
    };
  }
  if (contract.dependencies) {
    projected.dependencies = Object.fromEntries(Object.entries(contract.dependencies).slice(0, 64).map(([name, dependency]) => [
      redactDiagnostic(name), {
        mode: dependency.mode,
        ...(dependency.provider ? { provider: redactDiagnostic(dependency.provider) } : {}),
      },
    ]));
  }
  return projected;
}

function safeUrlOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const origin = new URL(value).origin;
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

function projectSourceForArtifacts(source: Awaited<ReturnType<typeof collectContext>>['source']): unknown {
  if (!source) return null;
  return {
    type: source.type,
    ...(source.url ? { url: redactDiagnostic(source.url) } : {}),
    ...(source.title ? { title: redactDiagnostic(source.title) } : {}),
    ...(source.prNumber !== undefined ? { prNumber: source.prNumber } : {}),
    ...(source.mrNumber !== undefined ? { mrNumber: source.mrNumber } : {}),
    ...(source.baseRef ? { baseRef: redactDiagnostic(source.baseRef) } : {}),
    ...(source.baseSha ? { baseSha: redactDiagnostic(source.baseSha) } : {}),
    ...(source.headRef ? { headRef: redactDiagnostic(source.headRef) } : {}),
    ...(source.headSha ? { headSha: redactDiagnostic(source.headSha) } : {}),
  };
}

async function executeGenericItems(items: readonly TestPlanItem[], context: ExecutionContext, dependencies: WorkflowDependencies): Promise<readonly ActionResult[]> {
  if (dependencies.executeGeneric) return dependencies.executeGeneric(items, context);
  const resources = dependencies.runnerRegistry
    ? { registry: dependencies.runnerRegistry, close: async () => undefined }
    : createDefaultRunnerRegistry(context.workspace.rootDir);
  const results: ActionResult[] = [];
  try {
    for (const item of items) results.push(await resources.registry.execute(item, context));
    return results;
  } finally {
    await resources.close().catch(() => undefined);
  }
}

function createDefaultRunnerRegistry(approvedRoot: string): { registry: RunnerRegistry; close: () => Promise<void> } {
  const transport = new UndiciSafeHttpTransport();
  const nativeExecutor: SandboxedCommandExecutor = process.env.NATIVE_SANDBOX_IMAGE
    ? new DockerSandboxedCommandExecutor({ image: process.env.NATIVE_SANDBOX_IMAGE, run: createCommandRunnerForWorkflow(approvedRoot) })
    : new UnsupportedSandboxedCommandExecutor();
  const native = new NativeActionRunner({
    sandboxProvider: new GitWorktreeExecutionSandboxProvider(),
    executor: nativeExecutor,
    envResolver: trustedEnvResolver(),
  });
  return {
    registry: new RunnerRegistry({ native, http: new HttpActionRunner({ transport }), mock: new MockActionRunner({ transport }) }),
    close: () => transport.close(),
  };
}

function createCommandRunnerForWorkflow(approvedRoot: string) {
  return createCommandRunner({ approvedRoots: [approvedRoot] });
}

function trustedEnvResolver(): TrustedEnvResolver {
  return { resolve: async (keys) => Object.fromEntries(keys.map((key) => [key, process.env[key] ?? ''])) };
}

function createExecutionContext(workspace: WorkspaceHandle, evidenceRoot: string, allowedOrigins: readonly string[]): ExecutionContext {
  return {
    workspace,
    evidenceRoot,
    allowedOrigins,
    networkPolicy: { allowPrivate: true },
    diagnosticEnv: process.env,
    signal: undefined,
  };
}

function collectAllowedOrigins(contract: Awaited<ReturnType<typeof resolveDeployContract>>): string[] {
  return [contract.entrypoints.api?.baseUrl, contract.entrypoints.web?.baseUrl, contract.healthCheck?.url]
    .filter((value): value is string => Boolean(value))
    .map((value) => new URL(value).origin)
    .filter((value, index, all) => all.indexOf(value) === index);
}

function dryRunActionResult(item: TestPlanItem): ActionResult {
  return { id: item.id, title: item.title, risk: item.risk.level, status: 'not_run', category: 'unknown', reason: 'dry-run 未执行动作。', evidence: {} };
}

function captureRuntimeEvents(runtime: AgentRuntime, events: AgentEvent[]): AgentRuntime {
  return {
    kind: runtime.kind,
    required: runtime.required,
    connect: (...args) => runtime.connect(...args),
    generateStructured: async (input) => {
      try {
        const result = await runtime.generateStructured(input);
        events.push(...result.events);
        return result;
      } catch (error) {
        if (error && typeof error === 'object' && 'events' in error && Array.isArray(error.events)) {
          events.push(...error.events as AgentEvent[]);
        }
        if (!events.some((event) => event.type === 'error')) {
          events.push({ type: 'error', message: 'Structured runtime generation failed.', at: new Date().toISOString() });
        }
        throw new Error('Structured runtime generation failed.');
      }
    },
    cancel: (reason) => runtime.cancel(reason),
    dispose: () => runtime.dispose(),
  };
}

function boundRuntimeEvents(events: readonly AgentEvent[]): AgentEvent[] {
  return events.slice(0, 512);
}

function toMatrix(plan: TestPlan, results: readonly ActionResult[]): TestMatrixItem[] {
  const byId = new Map(results.map((result) => [result.id, result]));
  return plan.items.map((item) => {
    const result = byId.get(item.id);
    const status: TestStatus = result?.status ?? 'not_run';
    return {
      id: item.id,
      source: item.source.startsWith('requirement:') ? 'requirement' : item.source.startsWith('regression:') ? 'regression' : 'diff',
      claim: item.title,
      risk: item.risk.level,
      layers: [item.action.kind === 'native' ? 'static' : item.action.kind === 'http' ? 'api' : item.action.kind === 'browser' ? 'browser' : 'mock'],
      method: item.action.kind,
      oracle: item.oracle,
      evidenceRequired: item.evidence.map((entry) => typeof entry === 'string' ? entry : entry.kind),
      status,
      ...(result?.reason ? { failureReason: result.reason } : {}),
      ...(result?.category ? { failureCategory: result.category } : {}),
      runtimeEvidence: result ? { files: result.evidence.files?.map((file) => ({ kind: file.kind === 'trace' ? 'trace' : file.kind === 'screenshot' ? 'screenshot' : file.kind === 'video' ? 'video' : 'other', path: file.path })) } : undefined,
    };
  });
}

async function writeGenericArtifacts(input: {
  outDir: string; testRunId: string; context: Awaited<ReturnType<typeof collectContext>>; workspace: WorkspaceHandle;
  scan: RepositoryScan; contract: Awaited<ReturnType<typeof resolveDeployContract>>; change: Awaited<ReturnType<typeof analyzeChange>>;
  plan: TestPlan; results: readonly ActionResult[]; matrix: TestMatrixItem[]; bundle: ReturnType<typeof bundleEvidence>;
  gate: ReturnType<typeof evaluateQualityGate>; materialized: Awaited<ReturnType<typeof materializeArtifacts>>; runtimeEvents: readonly AgentEvent[];
  runtimeMetadata: { kind: string; required: boolean };
}): Promise<Record<string, string>> {
  const paths = {
    runPath: join(input.outDir, 'run.json'), testPlanPath: join(input.outDir, 'test-plan.json'), eventsPath: join(input.outDir, 'agent-events.jsonl'),
    permissionAuditPath: join(input.outDir, 'permission-audit.jsonl'), generatedPatchPath: join(input.outDir, 'generated-tests.patch'), junitPath: join(input.outDir, 'junit.xml'),
    evidencePath: join(input.outDir, 'evidence-bundle.json'), qualityGatePath: join(input.outDir, 'quality-gate.json'), reportPath: join(input.outDir, 'report.md'), htmlReportPath: join(input.outDir, 'report.html'),
  };
  const safePlan = redactStructured(input.plan);
  const safeBundle = redactStructured(input.bundle);
  const safeGate = redactStructured(input.gate);
  const safeScan = redactStructured(input.scan);
  const safeResults = redactStructured(input.results);
  const safeGenerated = redactStructured(input.materialized);
  const safeSource = projectSourceForArtifacts(input.context.source);
  const safeContract = projectContractForArtifacts(input.contract);
  const safeEvents = redactStructured(input.runtimeEvents);
  await writeFile(paths.testPlanPath, JSON.stringify(safePlan, null, 2));
  await writeFile(paths.evidencePath, JSON.stringify(safeBundle, null, 2));
  await writeFile(paths.qualityGatePath, JSON.stringify(safeGate, null, 2));
  await writeFile(paths.eventsPath, (safeEvents as readonly AgentEvent[]).map((event) => JSON.stringify(event)).join('\n') + (input.runtimeEvents.length ? '\n' : ''));
  await writeFile(paths.permissionAuditPath, (safeEvents as readonly AgentEvent[]).filter((event) => event.type === 'permission').map((event) => JSON.stringify(event)).join('\n') + (input.runtimeEvents.some((event) => event.type === 'permission') ? '\n' : ''));
  await writeFile(paths.generatedPatchPath, 'generatedPatch' in input.bundle ? String((input.bundle as { generatedPatch: string }).generatedPatch) : '');
  await writeFile(paths.junitPath, generateJUnit(safeResults as readonly ActionResult[]));
  await writeFile(paths.runPath, JSON.stringify({ testRunId: input.testRunId, source: safeSource, revisions: input.workspace.revisions, runtime: { ...input.runtimeMetadata, eventCount: input.runtimeEvents.length }, scan: safeScan, contract: safeContract, decision: input.gate.decision, artifacts: paths, generated: safeGenerated, results: safeResults }, null, 2));
  return paths;
}

async function writeGenericFailureArtifacts(input: {
  outDir: string;
  testRunId: string;
  context: Awaited<ReturnType<typeof collectContext>>;
  workspace: WorkspaceHandle;
  scan: RepositoryScan;
  contract: Awaited<ReturnType<typeof resolveDeployContract>>;
  change: Awaited<ReturnType<typeof analyzeChange>>;
  runtime: AgentRuntime;
  runtimeEvents: readonly AgentEvent[];
  error: unknown;
}): Promise<void> {
  const detail = redactDiagnostic(input.error instanceof Error ? input.error.message : String(input.error));
  const plan: TestPlan = {
    version: 1,
    items: [],
    generatedArtifacts: [],
    gaps: [{ code: 'runtime-required-failed', detail: `Required agent runtime failed before producing a TestPlan: ${detail}`, severity: 'blocking' }],
  };
  const results: ActionResult[] = [];
  const matrix: TestMatrixItem[] = [];
  const bundle = bundleEvidence({ results, matrix, generated: [], testRunId: input.testRunId, changeSummary: input.change.summary });
  const gate = evaluateQualityGate({
    plan,
    results,
    gaps: [{ id: 'runtime-required-failed', severity: 'blocking', title: 'Agent runtime 失败', detail: plan.gaps[0]!.detail }],
  });
  const artifacts = await writeGenericArtifacts({
    outDir: input.outDir,
    testRunId: input.testRunId,
    context: input.context,
    workspace: input.workspace,
    scan: input.scan,
    contract: input.contract,
    change: input.change,
    plan,
    results,
    matrix,
    bundle,
    gate,
    materialized: [],
    runtimeEvents: input.runtimeEvents,
    runtimeMetadata: { kind: input.runtime.kind, required: input.runtime.required },
  });
  const reportInput = {
    decision: gate.decision,
    context: redactStructured(input.context) as typeof input.context,
    contract: projectContractForArtifacts(input.contract),
    changeAnalysis: redactStructured(input.change) as typeof input.change,
    matrix,
    evidence: redactStructured(bundle) as typeof bundle,
    projectDetection: detectProject(input.context),
    verificationGaps: gate.gaps,
    decisionReasons: gate.reasons,
    artifactPaths: artifacts,
  };
  await writeFile(artifacts.reportPath!, generateReport(reportInput));
  await writeFile(artifacts.htmlReportPath!, generateHtmlReport(reportInput));
}

export function decide(matrix: Array<{ risk: string; status: string; failureCategory?: string }>): Decision {
  return evaluateQualityGate({
    matrix: matrix as TestMatrixDecisionItem[],
    changeAnalysis: {
      summary: '',
      riskLevel: matrix.some((item) => item.risk === 'high') ? 'high' : 'medium',
      changedFiles: [],
      impactedApis: [],
      impactedPages: [],
      impactedJourneys: [],
      riskReasons: [],
    },
  }).decision;
}

type TestMatrixDecisionItem = TestMatrixItem;
