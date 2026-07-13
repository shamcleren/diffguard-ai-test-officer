#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { runWorkflow } from './orchestrator/workflow.js';
import { loadDotEnvLocalIntoEnv } from './runtime/env.js';
import { RUNTIME_MODES, type RuntimeMode } from './runtime/runtimeConfig.js';
import type { WorkflowInput } from './types.js';

const BROWSER_MOCK_MODES = ['allow', 'deny'] as const;
type BrowserMockMode = typeof BROWSER_MOCK_MODES[number];

interface ProgramDependencies {
  loadDotEnvLocalIntoEnv: typeof loadDotEnvLocalIntoEnv;
  runWorkflow: typeof runWorkflow;
  writeLine: (line: string) => void;
  setExitCode?: (code: number) => void;
}

interface RunCommandOptions {
  diff?: string;
  prUrl?: string;
  requirement?: string;
  contract: string;
  mode: string;
  llm: 'auto' | 'off' | 'required';
  runtime: string;
  browserMock: string;
  out: string;
  ci: boolean;
}

const defaultDependencies: ProgramDependencies = {
  loadDotEnvLocalIntoEnv,
  runWorkflow,
  writeLine: (line) => console.log(line),
  setExitCode: (code) => { process.exitCode = code; },
};

export function createProgram(dependencies: ProgramDependencies = defaultDependencies): Command {
  const program = new Command();
  program
    .name('diffguard')
    .description('AI 测试官：PR / 需求驱动的全链路测试 Agent')
    .version('0.1.0');

  program
    .command('run')
    .option('--diff <path>', 'PR diff 文件路径')
    .option('--pr-url <url>', 'GitHub PR URL 或 pulls 列表 URL')
    .option('--requirement <path>', '需求文档路径')
    .option('--contract <path>', 'ai-test.yaml 接入契约路径或 auto', 'ai-test.yaml')
    .option('--mode <mode>', 'dry-run | execute', 'dry-run')
    .option('--llm <mode>', 'auto | off | required', 'auto')
    .option('--runtime <mode>', RUNTIME_MODES.join(' | '), 'auto')
    .option('--browser-mock <mode>', BROWSER_MOCK_MODES.join(' | '), 'deny')
    .option('--ci', 'CI 模式：不建议合并=1，需要人工确认=2', false)
    .option('--out <path>', '报告输出目录', 'reports')
    .action(async (options: RunCommandOptions) => runCommand(options, dependencies));

  return program;
}

async function runCommand(options: RunCommandOptions, dependencies: ProgramDependencies): Promise<void> {
  await dependencies.loadDotEnvLocalIntoEnv();
  const workflowResult = await dependencies.runWorkflow(toWorkflowInput(options));

  dependencies.writeLine(`\nDiffGuard finished: ${workflowResult.decision}`);
  dependencies.writeLine(`Report: ${workflowResult.reportPath}`);
  dependencies.writeLine(`HTML Report: ${workflowResult.htmlReportPath}`);
  dependencies.writeLine(`Evidence: ${workflowResult.evidencePath}`);
  if (options.ci) {
    const exitCode = workflowResult.decision === '不建议合并' ? 1 : workflowResult.decision === '需要人工确认' ? 2 : 0;
    dependencies.setExitCode?.(exitCode);
  }
}

function toWorkflowInput(options: RunCommandOptions): WorkflowInput {
  const runtimeMode = parseRuntimeMode(options.runtime);
  const browserMock = parseBrowserMockMode(options.browserMock);

  if (!options.diff && !options.prUrl) {
    throw new Error('请提供 --diff <path> 或 --pr-url <url>');
  }

  return {
    diffPath: options.diff,
    prUrl: options.prUrl,
    requirementPath: options.requirement,
    contractPath: options.contract,
    mode: options.mode,
    llmMode: options.llm,
    runtimeMode,
    browserMock,
    outDir: options.out,
    ci: options.ci,
  };
}

function parseRuntimeMode(value: string): RuntimeMode {
  if (isRuntimeMode(value)) return value;
  throw new Error(`Invalid --runtime value: ${value}. Expected one of: ${RUNTIME_MODES.join(', ')}.`);
}

function isRuntimeMode(value: string): value is RuntimeMode {
  return RUNTIME_MODES.some((mode) => mode === value);
}

function parseBrowserMockMode(value: string): BrowserMockMode {
  if (isBrowserMockMode(value)) return value;
  throw new Error(`Invalid --browser-mock value: ${value}. Expected one of: ${BROWSER_MOCK_MODES.join(', ')}.`);
}

function isBrowserMockMode(value: string): value is BrowserMockMode {
  return BROWSER_MOCK_MODES.some((mode) => mode === value);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await createProgram().parseAsync(process.argv);
}
