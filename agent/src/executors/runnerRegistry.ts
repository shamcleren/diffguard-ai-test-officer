import type { CommandSpec, TestPlanItem } from '../planners/testPlan.js';
import type { WorkspaceHandle } from '../workspace/workspaceManager.js';
import { normalizeActionResult, type ActionResult } from './actionResult.js';
import type { ExecutionSandboxProvider } from './executionSandbox.js';
import type { SandboxedCommandExecutor, TrustedEnvResolver } from './nativeActionRunner.js';
import type { SafeHttpTransport } from './safeHttpTransport.js';
import { BrowserActionRunner } from './browserActionRunner.js';

export interface ExecutionContext {
  workspace: WorkspaceHandle;
  evidenceRoot: string;
  allowedOrigins: readonly string[];
  networkPolicy: { allowPrivate: boolean };
  diagnosticEnv?: Record<string, string | undefined>;
  signal?: AbortSignal;
  envResolver?: TrustedEnvResolver;
  sandboxProvider?: ExecutionSandboxProvider;
  commandExecutor?: SandboxedCommandExecutor;
  httpTransport?: SafeHttpTransport;
  browser?: unknown;
  browserService?: BrowserService;
}

export interface BrowserService {
  start(command: CommandSpec, options: { signal: AbortSignal; timeoutMs: number; baseUrl: string }): Promise<{
    waitForReady(): Promise<void>;
    stop(): Promise<void>;
  }>;
}

export interface ActionRunner {
  run(item: TestPlanItem, context: ExecutionContext): Promise<ActionResult>;
}

export interface RunnerRegistryOptions {
  native?: ActionRunner;
  http?: ActionRunner;
  browser?: ActionRunner;
  mock?: ActionRunner;
}

export class RunnerRegistry {
  private readonly sealedWorkspaces = new WeakSet<object>();
  private readonly runners: RunnerRegistryOptions;

  constructor(runners: RunnerRegistryOptions = {}) {
    this.runners = { ...runners, browser: runners.browser ?? new BrowserActionRunner() };
  }

  async execute(item: TestPlanItem, context: ExecutionContext): Promise<Readonly<ActionResult>> {
    if (!this.sealedWorkspaces.has(context.workspace)) {
      try {
        context.workspace.markExecutionStarted();
        this.sealedWorkspaces.add(context.workspace);
      } catch {
        return normalizeActionResult(failure(item, 'not_run', 'environment', 'Execution workspace could not be sealed.'), context.diagnosticEnv);
      }
    }

    const runner = this.runnerFor((item.action as { kind?: unknown }).kind);
    if (!runner) {
      return normalizeActionResult(
        failure(item, 'skipped', 'unknown', 'No runner is registered for this action kind.'),
        context.diagnosticEnv,
      );
    }

    try {
      return normalizeActionResult(await runner.run(item, context), context.diagnosticEnv);
    } catch {
      return normalizeActionResult(
        failure(item, 'failed', 'environment', 'Action runner could not be started.'),
        context.diagnosticEnv,
      );
    }
  }

  private runnerFor(kind: unknown): ActionRunner | undefined {
    if (kind === 'native') return this.runners.native;
    if (kind === 'http') return this.runners.http;
    if (kind === 'browser') return this.runners.browser;
    if (kind === 'mock') return this.runners.mock;
    return undefined;
  }
}

function failure(
  item: TestPlanItem,
  status: ActionResult['status'],
  category: NonNullable<ActionResult['category']>,
  reason: string,
): ActionResult {
  return {
    id: item.id,
    title: item.title,
    risk: item.risk.level,
    status,
    category,
    reason,
    evidence: {},
  };
}
