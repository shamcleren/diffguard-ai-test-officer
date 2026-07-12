import { spawn } from 'node:child_process';
import { extractValidationCommands } from '../collectors/validationCommands.js';

export interface GitHubPullRequestContext {
  owner: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  requirementText: string;
  diffText: string;
  baseRef?: string;
  baseSha?: string;
  headCloneUrl?: string;
  headRef?: string;
  headSha?: string;
  validationCommands: string[];
}

export interface PullRequestCollectorOptions {
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  token?: string;
  ghPrView?: (prUrl: string) => Promise<GitHubCliPullRequestSummary>;
  ghPrDiff?: (prUrl: string) => Promise<string>;
}

interface PullRequestSummary {
  number: number;
  title?: string;
  body?: string | null;
  base?: {
    ref?: string;
    sha?: string;
  };
  head?: {
    ref?: string;
    sha?: string;
    repo?: {
      clone_url?: string;
    };
  };
}

interface GitHubCliPullRequestSummary {
  number: number;
  title?: string;
  body?: string | null;
  baseRefName?: string;
  baseRefOid?: string;
  headRefName?: string;
  headRefOid?: string;
  headRepository?: {
    nameWithOwner?: string;
  };
}

export async function collectGitHubPullRequest(
  prUrl: string,
  options: PullRequestCollectorOptions = {},
): Promise<GitHubPullRequestContext> {
  const parsed = parseGitHubPullRequestUrl(prUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBaseUrl = options.apiBaseUrl ?? process.env.GITHUB_API_BASE_URL ?? 'https://api.github.com';
  const token = options.token ?? process.env.GITHUB_TOKEN;
  let fallback: { number: number; title?: string } | undefined;
  if (!parsed.number) {
    fallback = await fetchFirstOpenPullNumber({ ...parsed, fetchImpl, apiBaseUrl, token })
      .then((number) => ({ number }))
      .catch(() => fetchFirstOpenPullFromHtml({ ...parsed, fetchImpl }));
  }
  const number = parsed.number ?? fallback?.number;
  if (!number) throw new Error(`Unable to resolve pull request number for ${prUrl}`);
  const resolvedPrUrl = `https://github.com/${parsed.owner}/${parsed.repo}/pull/${number}`;
  const details: PullRequestSummary = await fetchPullDetails({ ...parsed, number, fetchImpl, apiBaseUrl, token })
    .catch(() => fetchPullDetailsWithGh(resolvedPrUrl, options.ghPrView))
    .catch(() => ({ number, title: fallback?.title, body: '' }));
  const diffText = await fetchText(`${resolvedPrUrl}.diff`, fetchImpl)
    .catch(() => fetchPullDiffWithGh(resolvedPrUrl, options.ghPrDiff));
  const title = details.title ?? `Pull request ${number}`;
  const body = details.body?.trim();
  const validationCommands = extractValidationCommands(body);

  return {
    owner: parsed.owner,
    repo: parsed.repo,
    number,
    url: resolvedPrUrl,
    title,
    requirementText: body ? `# GitHub PR #${number}: ${title}\n\n${body}` : `# GitHub PR #${number}: ${title}`,
    diffText,
    baseRef: details.base?.ref,
    baseSha: details.base?.sha,
    headCloneUrl: details.head?.repo?.clone_url,
    headRef: details.head?.ref,
    headSha: details.head?.sha,
    validationCommands,
  };
}

async function fetchPullDetailsWithGh(
  prUrl: string,
  ghPrView: PullRequestCollectorOptions['ghPrView'] = ghPrViewJson,
): Promise<PullRequestSummary> {
  const details = await ghPrView(prUrl);
  return {
    number: details.number,
    title: details.title,
    body: details.body,
    base: {
      ref: details.baseRefName,
      sha: details.baseRefOid,
    },
    head: {
      ref: details.headRefName,
      sha: details.headRefOid,
      repo: {
        clone_url: details.headRepository?.nameWithOwner
          ? `https://github.com/${details.headRepository.nameWithOwner}.git`
          : undefined,
      },
    },
  };
}

async function fetchPullDiffWithGh(
  prUrl: string,
  ghPrDiff: PullRequestCollectorOptions['ghPrDiff'] = ghPrDiffPatch,
): Promise<string> {
  return ghPrDiff(prUrl);
}

function parseGitHubPullRequestUrl(url: string): { owner: string; repo: string; number?: number } {
  const parsed = new URL(url);
  if (parsed.hostname !== 'github.com') throw new Error(`Only github.com pull request URLs are supported: ${url}`);

  const [owner, repo, segment, maybeNumber] = parsed.pathname.split('/').filter(Boolean);
  if (!owner || !repo || (segment !== 'pull' && segment !== 'pulls')) {
    throw new Error(`Expected a GitHub /pull/<number> or /pulls URL: ${url}`);
  }

  if (!maybeNumber) return { owner, repo };

  if (!/^[1-9][0-9]*$/.test(maybeNumber)) throw new Error(`Invalid pull request number in URL: ${url}`);
  const number = Number(maybeNumber);
  if (!Number.isSafeInteger(number)) throw new Error(`Invalid pull request number in URL: ${url}`);
  return { owner, repo, number };
}

async function fetchFirstOpenPullNumber(input: {
  owner: string;
  repo: string;
  fetchImpl: typeof fetch;
  apiBaseUrl: string;
  token?: string;
}): Promise<number> {
  const pulls = await fetchJson<PullRequestSummary[]>(
    `${input.apiBaseUrl}/repos/${input.owner}/${input.repo}/pulls?state=open&per_page=1`,
    input.fetchImpl,
    input.token,
  );
  const first = pulls[0];
  if (!first) throw new Error(`No open pull requests found for ${input.owner}/${input.repo}.`);
  return first.number;
}

async function fetchPullDetails(input: {
  owner: string;
  repo: string;
  number: number;
  fetchImpl: typeof fetch;
  apiBaseUrl: string;
  token?: string;
}): Promise<PullRequestSummary> {
  return fetchJson<PullRequestSummary>(
    `${input.apiBaseUrl}/repos/${input.owner}/${input.repo}/pulls/${input.number}`,
    input.fetchImpl,
    input.token,
  );
}

async function fetchFirstOpenPullFromHtml(input: {
  owner: string;
  repo: string;
  fetchImpl: typeof fetch;
}): Promise<{ number: number; title?: string }> {
  const html = await fetchText(`https://github.com/${input.owner}/${input.repo}/pulls`, input.fetchImpl);
  const owner = escapeRegExp(input.owner);
  const repo = escapeRegExp(input.repo);
  const match = html.match(new RegExp(`href="/${owner}/${repo}/pull/(\\d+)"[^>]*>([^<]*)`, 'i'))
    ?? html.match(/href="[^"]*\/pull\/(\d+)"[^>]*>([^<]*)/i);
  const number = match?.[1] ? Number.parseInt(match[1], 10) : undefined;
  if (!number) throw new Error(`Unable to parse first pull request from GitHub pulls page for ${input.owner}/${input.repo}.`);
  const title = match?.[2]?.replace(/\s+/g, ' ').trim();
  return { number, title: title || undefined };
}

async function fetchJson<T>(url: string, fetchImpl: typeof fetch, token?: string): Promise<T> {
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`GitHub request failed: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}

async function fetchText(url: string, fetchImpl: typeof fetch): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    if (fetchImpl === fetch) return curlText(url);
    throw error;
  }
  if (!response.ok) throw new Error(`GitHub diff request failed: ${response.status} ${await response.text()}`);
  return response.text();
}

function curlText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('curl', ['-L', url], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`curl failed with ${code}: ${stderr.slice(0, 500)}`));
    });
  });
}

function ghPrViewJson(url: string): Promise<GitHubCliPullRequestSummary> {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', [
      'pr',
      'view',
      url,
      '--json',
      'title,body,baseRefName,baseRefOid,headRefName,headRefOid,headRepository,number',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`gh pr view failed with ${code}: ${stderr.slice(0, 500)}`));
        return;
      }

      try {
        resolve(JSON.parse(stdout) as GitHubCliPullRequestSummary);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function ghPrDiffPatch(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', ['pr', 'diff', url, '--patch'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`gh pr diff failed with ${code}: ${stderr.slice(0, 500)}`));
    });
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
