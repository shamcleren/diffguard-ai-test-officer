import { readFile } from 'node:fs/promises';
import type { WorkflowInput } from '../types.js';
import { collectGitHubPullRequest } from '../github/pullRequestCollector.js';

export interface CollectedContext {
  diffText: string;
  requirementText?: string;
  changedPaths: string[];
  rawInput: WorkflowInput;
  source?: {
    type: 'file' | 'github-pr';
    url?: string;
    title?: string;
    baseRef?: string;
    baseSha?: string;
    headSha?: string;
    validationCommands?: string[];
  };
}

export async function collectContext(input: WorkflowInput): Promise<CollectedContext> {
  const prContext = input.prUrl ? await collectGitHubPullRequest(input.prUrl) : undefined;
  if (!input.diffPath && !prContext) {
    throw new Error('Either --diff or --pr-url is required.');
  }

  const diffText = input.diffPath ? await readFile(input.diffPath, 'utf-8') : prContext?.diffText ?? '';
  const requirementText = input.requirementPath
    ? await readFile(input.requirementPath, 'utf-8')
    : prContext?.requirementText;

  const changedPaths = Array.from(diffText.matchAll(/^diff --git a\/(.*?) b\/(.*?)$/gm))
    .map((match) => match[2])
    .filter(Boolean) as string[];

  return {
    diffText,
    requirementText,
    changedPaths,
    rawInput: input,
    source: prContext
      ? {
          type: 'github-pr',
          url: prContext.url,
          title: prContext.title,
          baseRef: prContext.baseRef,
          baseSha: prContext.baseSha,
          headSha: prContext.headSha,
          validationCommands: prContext.validationCommands,
        }
      : { type: 'file' },
  };
}
