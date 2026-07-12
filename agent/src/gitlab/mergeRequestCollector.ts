import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractValidationCommands } from '../collectors/validationCommands.js';

export interface GitLabMergeRequestContext {
  host: string;
  projectPath: string;
  iid: number;
  url: string;
  title: string;
  requirementText: string;
  diffText: string;
  cloneUrl: string;
  headCloneUrl?: string;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  validationCommands: string[];
}

export interface GitLabMergeRequestCollectorOptions {
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  token?: string;
  runCommand?: GitCommandRunner;
  makeTempDir?: () => Promise<string>;
}

interface GitLabMergeRequestSummary {
  id?: number;
  iid: number;
  title?: string;
  description?: string | null;
  source_branch?: string;
  target_branch?: string;
  sha?: string;
  source_project_id?: number;
  target_project_id?: number;
  diff_refs?: {
    base_sha?: string;
    head_sha?: string;
    start_sha?: string;
  };
  base_commit_sha?: string;
  base_commit?: string;
  target_branch_sha?: string;
  target_commit_sha?: string;
  target_commit?: string;
  source_commit?: string;
}

interface GitLabMergeRequestChange {
  old_path: string;
  new_path: string;
  new_file?: boolean;
  deleted_file?: boolean;
  renamed_file?: boolean;
  diff: string;
}

interface GitLabMergeRequestChangesResponse {
  changes?: GitLabMergeRequestChange[];
}

interface GitLabProjectSummary {
  id: number | string;
  path_with_namespace?: string;
  http_url_to_repo?: string;
  https_url_to_repo?: string;
  ssh_url_to_repo?: string;
}

interface FetchMergeRequestResult {
  details: GitLabMergeRequestSummary;
  changesResponse?: GitLabMergeRequestChangesResponse;
  cloneUrl?: string;
  headCloneUrl?: string;
}

interface GitCommandResult {
  command: string;
  exitCode: number;
  stdout?: string;
  stdoutTail?: string;
  stderrTail?: string;
}

type GitCommandRunner = (command: string, options: { cwd: string; timeoutMs: number }) => Promise<GitCommandResult>;

export function isGitLabMergeRequestUrl(url: string): boolean {
  const parsed = new URL(url);
  return parsed.pathname.includes('/-/merge_requests/');
}

export async function collectGitLabMergeRequest(
  mrUrl: string,
  options: GitLabMergeRequestCollectorOptions = {},
): Promise<GitLabMergeRequestContext> {
  const parsed = parseGitLabMergeRequestUrl(mrUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBaseUrls = options.apiBaseUrl ? [options.apiBaseUrl] : [`${parsed.origin}/api/v4`, `${parsed.origin}/api/v3`];
  const token = options.token
    ?? process.env.GITLAB_TOKEN
    ?? process.env.GITLAB_PRIVATE_TOKEN
    ?? process.env.GONGFENG_TOKEN
    ?? process.env.GONGFENG_PRIVATE_TOKEN
    ?? process.env.PRIVATE_TOKEN;
  const { details, changesResponse, cloneUrl, headCloneUrl } = await fetchMergeRequestWithFallback({
    apiBaseUrls,
    projectPath: parsed.projectPath,
    iid: parsed.iid,
    fetchImpl,
    token,
  });
  const title = details.title ?? `Merge request ${parsed.iid}`;
  const description = details.description?.trim();
  const baseRef = details.target_branch;
  const headRef = details.source_branch;
  const baseSha = details.diff_refs?.base_sha
    ?? details.diff_refs?.start_sha
    ?? details.base_commit_sha
    ?? details.base_commit
    ?? details.target_branch_sha
    ?? details.target_commit_sha
    ?? details.target_commit;
  const headSha = details.diff_refs?.head_sha ?? details.sha ?? details.source_commit;
  const resolvedCloneUrl = cloneUrl ?? `${parsed.origin}/${parsed.projectPath}.git`;
  const resolvedHeadCloneUrl = details.source_project_id
    && details.target_project_id
    && details.source_project_id === details.target_project_id
    ? resolvedCloneUrl
    : headCloneUrl;
  const changes = changesResponse?.changes ?? [];
  const diffText = changes.length > 0
    ? buildUnifiedDiff(changes)
    : await buildDiffFromGit({
        cloneUrl: resolvedCloneUrl,
        baseRef,
        baseSha,
        headRef,
        headSha,
        runCommand: options.runCommand ?? runShellCommand,
        makeTempDir: options.makeTempDir ?? (() => mkdtemp(join(tmpdir(), 'diffguard-mr-diff-'))),
      });

  return {
    host: parsed.host,
    projectPath: parsed.projectPath,
    iid: parsed.iid,
    url: mrUrl,
    title,
    requirementText: description ? `# GitLab MR !${parsed.iid}: ${title}\n\n${description}` : `# GitLab MR !${parsed.iid}: ${title}`,
    diffText,
    cloneUrl: resolvedCloneUrl,
    headCloneUrl: resolvedHeadCloneUrl,
    baseRef,
    baseSha,
    headRef,
    headSha,
    validationCommands: extractValidationCommands(description),
  };
}

async function fetchMergeRequestWithFallback(input: {
  apiBaseUrls: string[];
  projectPath: string;
  iid: number;
  fetchImpl: typeof fetch;
  token?: string;
}): Promise<FetchMergeRequestResult> {
  const errors: string[] = [];
  const encodedProjectPath = encodeURIComponent(input.projectPath);
  for (const apiBaseUrl of input.apiBaseUrls) {
    try {
      const details = await fetchJson<GitLabMergeRequestSummary>(
        `${apiBaseUrl}/projects/${encodedProjectPath}/merge_requests/${input.iid}`,
        input.fetchImpl,
        input.token,
      );
      const changesResponse = await fetchJson<GitLabMergeRequestChangesResponse>(
        `${apiBaseUrl}/projects/${encodedProjectPath}/merge_requests/${input.iid}/changes`,
        input.fetchImpl,
        input.token,
      );
      const headCloneUrl = details.source_project_id === details.target_project_id
        ? undefined
        : await fetchSourceProjectCloneUrl(apiBaseUrl, details, input.fetchImpl, input.token);
      return { details, changesResponse, headCloneUrl };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(message);
      if (!isRetryableApiShapeError(message)) break;
    }

    try {
      return await fetchMergeRequestFromProjectList({
        apiBaseUrl,
        projectPath: input.projectPath,
        iid: input.iid,
        fetchImpl: input.fetchImpl,
        token: input.token,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(message);
      if (!isRetryableApiShapeError(message)) break;
    }
  }

  const hint = input.token
    ? ''
    : ' Set GITLAB_TOKEN or GONGFENG_TOKEN with read-only MR API access.';
  throw new Error(`Unable to collect GitLab merge request through API.${hint} Attempts: ${errors.join(' | ')}`);
}

async function fetchMergeRequestFromProjectList(input: {
  apiBaseUrl: string;
  projectPath: string;
  iid: number;
  fetchImpl: typeof fetch;
  token?: string;
}): Promise<FetchMergeRequestResult> {
  const project = await resolveProjectFromSearch(input);
  const projectId = encodeURIComponent(String(project.id));
  const candidates = await fetchJson<GitLabMergeRequestSummary[]>(
    `${input.apiBaseUrl}/projects/${projectId}/merge_requests?iid=${encodeURIComponent(String(input.iid))}&per_page=5`,
    input.fetchImpl,
    input.token,
  );
  const details = candidates.find((candidate) => candidate.iid === input.iid) ?? candidates[0];
  if (!details) {
    throw new Error(`GitLab request failed: 404 merge request iid ${input.iid} not found in project ${input.projectPath}`);
  }

  const changesResponse = await fetchChangesIfAvailable({
    apiBaseUrl: input.apiBaseUrl,
    projectId,
    details,
    fetchImpl: input.fetchImpl,
    token: input.token,
  });
  const cloneUrl = project.https_url_to_repo ?? project.http_url_to_repo ?? project.ssh_url_to_repo;
  const headCloneUrl = String(details.source_project_id) === String(project.id)
    ? cloneUrl
    : await fetchSourceProjectCloneUrl(input.apiBaseUrl, details, input.fetchImpl, input.token);

  return {
    details,
    changesResponse,
    cloneUrl,
    headCloneUrl,
  };
}

async function fetchSourceProjectCloneUrl(
  apiBaseUrl: string,
  details: GitLabMergeRequestSummary,
  fetchImpl: typeof fetch,
  token?: string,
): Promise<string | undefined> {
  if (!details.source_project_id) return undefined;
  try {
    const project = await fetchJson<GitLabProjectSummary>(
      `${apiBaseUrl}/projects/${encodeURIComponent(String(details.source_project_id))}`,
      fetchImpl,
      token,
    );
    return project.https_url_to_repo ?? project.ssh_url_to_repo;
  } catch {
    return undefined;
  }
}

async function resolveProjectFromSearch(input: {
  apiBaseUrl: string;
  projectPath: string;
  fetchImpl: typeof fetch;
  token?: string;
}): Promise<GitLabProjectSummary> {
  const repoName = input.projectPath.split('/').filter(Boolean).at(-1) ?? input.projectPath;
  const projects = await fetchJson<GitLabProjectSummary[]>(
    `${input.apiBaseUrl}/projects?search=${encodeURIComponent(repoName)}&per_page=20`,
    input.fetchImpl,
    input.token,
  );
  const project = projects.find((candidate) => candidate.path_with_namespace === input.projectPath)
    ?? projects.find((candidate) => candidate.path_with_namespace?.endsWith(`/${repoName}`));
  if (!project) {
    throw new Error(`GitLab request failed: 404 project ${input.projectPath} not found through search`);
  }
  return project;
}

async function fetchChangesIfAvailable(input: {
  apiBaseUrl: string;
  projectId: string;
  details: GitLabMergeRequestSummary;
  fetchImpl: typeof fetch;
  token?: string;
}): Promise<GitLabMergeRequestChangesResponse | undefined> {
  const candidateIds = [input.details.id, input.details.iid]
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  for (const candidateId of candidateIds) {
    try {
      return await fetchJson<GitLabMergeRequestChangesResponse>(
        `${input.apiBaseUrl}/projects/${input.projectId}/merge_requests/${candidateId}/changes`,
        input.fetchImpl,
        input.token,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isRetryableApiShapeError(message)) throw error;
    }
  }
  return undefined;
}

function isRetryableApiShapeError(message: string): boolean {
  return /GitLab request failed: (404|405)\b/.test(message);
}

function parseGitLabMergeRequestUrl(url: string): { origin: string; host: string; projectPath: string; iid: number } {
  const parsed = new URL(url);
  const marker = '/-/merge_requests/';
  const markerIndex = parsed.pathname.indexOf(marker);
  if (markerIndex < 0) throw new Error(`Expected a GitLab /-/merge_requests/<iid> URL: ${url}`);

  const projectPath = parsed.pathname.slice(1, markerIndex);
  const iidText = parsed.pathname.slice(markerIndex + marker.length).split('/')[0];
  if (!projectPath || !iidText || !/^[1-9][0-9]*$/.test(iidText)) {
    throw new Error(`Invalid GitLab merge request URL: ${url}`);
  }
  const iid = Number(iidText);
  if (!Number.isSafeInteger(iid)) throw new Error(`Invalid GitLab merge request URL: ${url}`);

  return { origin: parsed.origin, host: parsed.host, projectPath, iid };
}

async function fetchJson<T>(url: string, fetchImpl: typeof fetch, token?: string): Promise<T> {
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      ...(token ? { 'private-token': token } : {}),
    },
  });
  if (!response.ok) throw new Error(`GitLab request failed: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}

function buildUnifiedDiff(changes: GitLabMergeRequestChange[]): string {
  return changes.map((change) => {
    const oldPath = change.old_path;
    const newPath = change.new_path;
    const oldHeader = change.new_file ? '/dev/null' : `a/${oldPath}`;
    const newHeader = change.deleted_file ? '/dev/null' : `b/${newPath}`;
    return [
      `diff --git a/${oldPath} b/${newPath}`,
      `--- ${oldHeader}`,
      `+++ ${newHeader}`,
      ensureTrailingNewline(change.diff),
    ].join('\n');
  }).join('\n');
}

async function buildDiffFromGit(input: {
  cloneUrl: string;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  runCommand: GitCommandRunner;
  makeTempDir: () => Promise<string>;
}): Promise<string> {
  if (!input.baseSha || !input.headSha) {
    throw new Error('Unable to collect merge request diff: API did not return file changes or comparable base/head commits.');
  }

  const timeoutMs = readCollectTimeoutMs();
  const root = await input.makeTempDir();
  const repoDir = join(root, 'repo');
  await assertCommandSucceeded(await input.runCommand(`git clone --no-checkout ${shellArg(input.cloneUrl)} repo`, { cwd: root, timeoutMs }));
  await assertCommandSucceeded(await input.runCommand(`git fetch --depth 1 origin ${shellArg(input.baseRef ?? input.baseSha)}`, { cwd: repoDir, timeoutMs }));
  await assertCommandSucceeded(await input.runCommand(`git fetch --depth 1 origin ${shellArg(input.headRef ?? input.headSha)}`, { cwd: repoDir, timeoutMs }));
  const diff = await input.runCommand(`git diff --no-ext-diff --find-renames ${shellArg(input.baseSha)} ${shellArg(input.headSha)}`, { cwd: repoDir, timeoutMs });
  await assertCommandSucceeded(diff);
  return diff.stdout ?? diff.stdoutTail ?? '';
}

async function assertCommandSucceeded(result: GitCommandResult): Promise<void> {
  if (result.exitCode === 0) return;
  throw new Error(`Unable to collect merge request diff through git. Command failed: ${result.command}\n${result.stderrTail ?? result.stdoutTail ?? ''}`);
}

function runShellCommand(command: string, options: { cwd: string; timeoutMs: number }): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: options.cwd,
      shell: true,
      env: process.env,
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, options.timeoutMs);
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ command, exitCode: 1, stderrTail: error.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        command,
        exitCode: code ?? 1,
        stdout,
        stdoutTail: tail(stdout),
        stderrTail: signal ? tail(`${stderr}\nterminated by ${signal}`) : tail(stderr),
      });
    });
  });
}

function readCollectTimeoutMs(): number {
  const value = Number.parseInt(process.env.DIFFGUARD_MR_COLLECT_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : 10 * 60_000;
}

function shellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function tail(value: string, maxLength = 4000): string {
  return value.length > maxLength ? value.slice(value.length - maxLength) : value;
}

function ensureTrailingNewline(value: string): string {
  return value.endsWith('\n') ? value : `${value}\n`;
}
