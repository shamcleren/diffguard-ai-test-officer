import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkflowInput, WorkflowResult } from './types.js';
import { createProgram } from './index.js';

test('run defaults runtime policy to auto and browser mocks to deny', async () => {
  const workflowInputs: WorkflowInput[] = [];
  const program = createProgram(createDependencies(workflowInputs));

  await program.parseAsync(['run', '--diff', 'change.diff'], { from: 'user' });

  assert.equal(workflowInputs.length, 1);
  const workflowInput = workflowInputs[0];
  assert.ok(workflowInput);
  assert.equal(workflowInput.runtimeMode, 'auto');
  assert.equal(workflowInput.browserMock, 'deny');
  assert.equal(workflowInput.llmMode, 'auto');
});

test('run rejects an invalid runtime before starting the workflow', async () => {
  const workflowInputs: WorkflowInput[] = [];
  const program = createProgram(createDependencies(workflowInputs));

  await assert.rejects(
    program.parseAsync(['run', '--diff', 'change.diff', '--runtime', 'invalid'], { from: 'user' }),
    /Invalid --runtime value: invalid/,
  );
  assert.equal(workflowInputs.length, 0);
});

test('run rejects an invalid browser mock policy before starting the workflow', async () => {
  const workflowInputs: WorkflowInput[] = [];
  const program = createProgram(createDependencies(workflowInputs));

  await assert.rejects(
    program.parseAsync(['run', '--diff', 'change.diff', '--browser-mock', 'invalid'], { from: 'user' }),
    /Invalid --browser-mock value: invalid/,
  );
  assert.equal(workflowInputs.length, 0);
});

test('run preserves the legacy llm option', async () => {
  const workflowInputs: WorkflowInput[] = [];
  const program = createProgram(createDependencies(workflowInputs));

  await program.parseAsync(['run', '--diff', 'change.diff', '--llm', 'required'], { from: 'user' });

  const workflowInput = workflowInputs[0];
  assert.ok(workflowInput);
  assert.equal(workflowInput.llmMode, 'required');
});

function createDependencies(workflowInputs: WorkflowInput[]) {
  return {
    loadDotEnvLocalIntoEnv: async () => undefined,
    runWorkflow: async (input: WorkflowInput): Promise<WorkflowResult> => {
      workflowInputs.push(input);
      return {
        decision: '建议合并',
        reportPath: 'report.md',
        htmlReportPath: 'report.html',
        evidencePath: 'evidence.json',
      };
    },
    writeLine: () => undefined,
  };
}
