#!/usr/bin/env node
import { Command } from 'commander';
import { runWorkflow } from './orchestrator/workflow.js';
import { loadDotEnvLocalIntoEnv } from './runtime/env.js';
import type { RuntimeMode } from './runtime/runtimeConfig.js';

const RUNTIME_MODES = ['auto', 'codebuddy-acp', 'openai-compatible', 'off'] as const;
const BROWSER_MOCK_MODES = ['allow', 'deny'] as const;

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
  .option('--contract <path>', 'ai-test.yaml 接入契约路径', 'ai-test.yaml')
  .option('--mode <mode>', 'dry-run | execute', 'dry-run')
  .option('--llm <mode>', 'auto | off | required', 'auto')
  .option('--runtime <mode>', 'auto | codebuddy-acp | openai-compatible | off', 'auto')
  .option('--browser-mock <mode>', 'allow | deny', 'deny')
  .option('--out <path>', '报告输出目录', 'reports')
  .action(async (options) => {
    await loadDotEnvLocalIntoEnv();

    const runtimeMode = parseRuntimeMode(options.runtime);
    const browserMock = parseBrowserMockMode(options.browserMock);

    if (!options.diff && !options.prUrl) {
      throw new Error('请提供 --diff <path> 或 --pr-url <url>');
    }

    const result = await runWorkflow({
      diffPath: options.diff,
      prUrl: options.prUrl,
      requirementPath: options.requirement,
      contractPath: options.contract,
      mode: options.mode,
      llmMode: options.llm,
      runtimeMode,
      browserMock,
      outDir: options.out,
    });

    console.log(`\nDiffGuard finished: ${result.decision}`);
    console.log(`Report: ${result.reportPath}`);
    console.log(`HTML Report: ${result.htmlReportPath}`);
    console.log(`Evidence: ${result.evidencePath}`);
  });

program.parseAsync(process.argv);

function parseRuntimeMode(value: string): RuntimeMode {
  if (RUNTIME_MODES.some((mode) => mode === value)) return value as RuntimeMode;
  throw new Error(`Invalid --runtime value: ${value}. Expected one of: ${RUNTIME_MODES.join(', ')}.`);
}

function parseBrowserMockMode(value: string): 'allow' | 'deny' {
  if (BROWSER_MOCK_MODES.some((mode) => mode === value)) return value as 'allow' | 'deny';
  throw new Error(`Invalid --browser-mock value: ${value}. Expected one of: ${BROWSER_MOCK_MODES.join(', ')}.`);
}
