import { readFile } from 'node:fs/promises';
import type { WorkflowInput } from '../types.js';
import { collectGitHubPullRequest, type GitHubPullRequestContext } from '../github/pullRequestCollector.js';
import { collectGitLabMergeRequest, isGitLabMergeRequestUrl, type GitLabMergeRequestContext } from '../gitlab/mergeRequestCollector.js';

export interface CollectedContext {
  diffText: string;
  requirementText?: string;
  changedPaths: string[];
  rawInput: WorkflowInput;
  source?: {
    type: 'file' | 'github-pr' | 'gitlab-mr';
    url?: string;
    title?: string;
    cloneUrl?: string;
    headCloneUrl?: string;
    repoRoot?: string;
    prNumber?: number;
    mrNumber?: number;
    baseRef?: string;
    baseSha?: string;
    headRef?: string;
    headSha?: string;
    validationCommands?: string[];
  };
}

export interface ContextCollectorOptions {
  collectGitHubPullRequest?: typeof collectGitHubPullRequest;
  collectGitLabMergeRequest?: typeof collectGitLabMergeRequest;
}

type PullRequestContext = GitHubPullRequestContext | GitLabMergeRequestContext;

export async function collectContext(input: WorkflowInput, options: ContextCollectorOptions = {}): Promise<CollectedContext> {
  const prContext = input.prUrl ? await collectPullRequest(input.prUrl, options) : undefined;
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
    source: prContext ? toSource(prContext) : { type: 'file', repoRoot: input.repoRoot ?? process.cwd() },
  };
}

async function collectPullRequest(prUrl: string, options: ContextCollectorOptions): Promise<PullRequestContext> {
  return isGitLabMergeRequestUrl(prUrl)
    ? (options.collectGitLabMergeRequest ?? collectGitLabMergeRequest)(prUrl)
    : (options.collectGitHubPullRequest ?? collectGitHubPullRequest)(prUrl);
}

function toSource(prContext: PullRequestContext): NonNullable<CollectedContext['source']> {
  if ('projectPath' in prContext) {
    return {
      type: 'gitlab-mr',
      url: prContext.url,
      title: prContext.title,
      cloneUrl: prContext.cloneUrl,
      headCloneUrl: prContext.headCloneUrl,
      mrNumber: prContext.iid,
      baseRef: prContext.baseRef,
      baseSha: prContext.baseSha,
      headRef: prContext.headRef,
      headSha: prContext.headSha,
      validationCommands: prContext.validationCommands,
    };
  }

  return {
    type: 'github-pr',
    url: prContext.url,
    title: prContext.title,
    cloneUrl: `https://github.com/${prContext.owner}/${prContext.repo}.git`,
    headCloneUrl: prContext.headCloneUrl,
    prNumber: prContext.number,
    baseRef: prContext.baseRef,
    baseSha: prContext.baseSha,
    headRef: prContext.headRef,
    headSha: prContext.headSha,
    validationCommands: prContext.validationCommands,
  };
}
