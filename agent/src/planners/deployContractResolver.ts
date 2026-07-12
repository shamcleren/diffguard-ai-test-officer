import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import YAML from 'yaml';
import type { DeployContract } from '../types.js';
import type { RepositoryScan, RepositoryScanGap } from '../scanners/repositoryScanner.js';

const MAX_CONTRACT_BYTES = 256 * 1024;
const MAX_YAML_ALIASES = 20;
const MAX_OBJECT_NODES = 2_000;
const MAX_OBJECT_DEPTH = 20;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export async function resolveDeployContract(path: string, scan?: RepositoryScan): Promise<DeployContract> {
  if (!scan) return resolveLegacyContract(path);
  const detected = detectedContract(scan);
  if (path === 'auto') return detected;

  const parsed = await loadContractYaml(path, scan.rootDir);
  validateExplicitContract(parsed);
  return overlayContract(detected, parsed);
}

async function resolveLegacyContract(path: string): Promise<DeployContract> {
  const text = await readFile(path, 'utf-8');
  let parsed: unknown;
  try {
    parsed = YAML.parse(text, { maxAliasCount: MAX_YAML_ALIASES });
  } catch {
    throw new Error('Unable to parse deploy contract YAML.');
  }
  assertSafeYamlObject(parsed);
  if (!isRecord(parsed)) throw new Error('Deploy contract YAML must contain an object.');
  validateExplicitContract(parsed);
  const contract = parsed as unknown as DeployContract;
  if (!contract.app?.name) throw new Error('ai-test.yaml 缺少 app.name');
  return contract;
}

function detectedContract(scan: RepositoryScan): DeployContract {
  const entrypoints: DeployContract['entrypoints'] = {
    ...(scan.entrypoints.web ? { web: { baseUrl: scan.entrypoints.web } } : {}),
    ...(scan.entrypoints.api ? { api: { baseUrl: scan.entrypoints.api } } : {}),
  };
  const gaps = [...scan.gaps];
  if (!scan.entrypoints.web && scan.components.some((component) => component.role === 'web')) {
    addGap(gaps, { code: 'web-entrypoint-unknown', detail: 'Web base URL requires explicit deployment configuration.' });
  }
  if (!scan.entrypoints.api && scan.components.some((component) => component.role === 'api')) {
    addGap(gaps, { code: 'api-entrypoint-unknown', detail: 'API base URL requires explicit deployment configuration.' });
  }
  addGap(gaps, { code: 'health-check-unknown', detail: 'Health check URL requires explicit deployment configuration.' });

  return {
    app: { name: basename(scan.rootDir) || 'detected-project', repoRoot: scan.rootDir },
    deploy: { type: 'auto' },
    entrypoints,
    project: {
      detection: {
        enabled: true,
        ...(scan.packageManager ? { packageManager: scan.packageManager } : {}),
        components: structuredClone(scan.components),
        commands: structuredClone(scan.commands),
        relevantFiles: [...scan.relevantFiles],
      },
    },
    verificationGaps: sortGaps(gaps),
  };
}

async function loadContractYaml(path: string, rootDir: string): Promise<Record<string, unknown>> {
  validateContractPath(path);
  const approvedRoot = await realpath(resolve(rootDir));
  const absolute = isAbsolute(path) ? resolve(path) : resolve(approvedRoot, path);
  assertInside(approvedRoot, absolute);
  const metadata = await lstat(absolute);
  if (metadata.isSymbolicLink()) throw new Error('Deploy contract path must not be a symbolic link.');
  if (!metadata.isFile()) throw new Error('Deploy contract path must be a regular file.');
  if (metadata.size > MAX_CONTRACT_BYTES) throw new Error('Deploy contract YAML exceeds the maximum size.');
  const actual = await realpath(absolute);
  assertInside(approvedRoot, actual);

  let parsed: unknown;
  try {
    parsed = YAML.parse(await readFile(actual, 'utf8'), { maxAliasCount: MAX_YAML_ALIASES });
  } catch {
    throw new Error('Unable to parse deploy contract YAML.');
  }
  assertSafeYamlObject(parsed);
  if (!isRecord(parsed)) throw new Error('Deploy contract YAML must contain an object.');
  return parsed;
}

function validateContractPath(path: string): void {
  if (!path || /[\u0000\r\n]/.test(path)) throw new Error('Deploy contract path is invalid.');
  const normalized = path.replaceAll('\\', '/');
  if (normalized.split('/').includes('..')) throw new Error('Deploy contract path traversal is forbidden.');
}

function assertInside(rootDir: string, candidate: string): void {
  const child = relative(rootDir, candidate);
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error('Deploy contract path is outside the approved repository root.');
  }
}

function assertSafeYamlObject(value: unknown): void {
  const seen = new Set<object>();
  let nodes = 0;
  const visit = (current: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > MAX_OBJECT_NODES) throw new Error('Deploy contract YAML object limit exceeded.');
    if (depth > MAX_OBJECT_DEPTH) throw new Error('Deploy contract YAML nesting limit exceeded.');
    if (typeof current === 'string' && current.length > MAX_CONTRACT_BYTES) throw new Error('Deploy contract YAML string is too large.');
    if (current === null || typeof current !== 'object') return;
    if (seen.has(current)) throw new Error('Deploy contract YAML aliases are not supported.');
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) visit(item, depth + 1);
      return;
    }
    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) throw new Error('Deploy contract YAML contains an unexpected object type.');
    for (const [key, item] of Object.entries(current)) {
      if (UNSAFE_KEYS.has(key)) throw new Error(`Deploy contract YAML contains unsafe key ${key}.`);
      visit(item, depth + 1);
    }
  };
  visit(value, 0);
}

function validateExplicitContract(value: Record<string, unknown>): void {
  if ('app' in value && !isRecord(value.app)) throw new Error('Deploy contract app must be an object.');
  if ('deploy' in value && !isRecord(value.deploy)) throw new Error('Deploy contract deploy must be an object.');
  if ('healthCheck' in value && !isRecord(value.healthCheck)) throw new Error('Deploy contract healthCheck must be an object.');
  if ('entrypoints' in value && !isRecord(value.entrypoints)) throw new Error('Deploy contract entrypoints must be an object.');
  if ('project' in value && !isRecord(value.project)) throw new Error('Deploy contract project must be an object.');
  if ('observability' in value && !isRecord(value.observability)) throw new Error('Deploy contract observability must be an object.');
  if ('dependencies' in value && !isRecord(value.dependencies)) throw new Error('Deploy contract dependencies must be an object.');
  if ('seed' in value && !isRecord(value.seed)) throw new Error('Deploy contract seed must be an object.');
  validateKnownScalars(value);
}

function validateKnownScalars(value: Record<string, unknown>): void {
  const app = isRecord(value.app) ? value.app : undefined;
  if (app?.name !== undefined && typeof app.name !== 'string') throw new Error('Deploy contract app.name must be a string.');
  if (app?.repoRoot !== undefined && typeof app.repoRoot !== 'string') throw new Error('Deploy contract app.repoRoot must be a string.');
  const health = isRecord(value.healthCheck) ? value.healthCheck : undefined;
  if (health?.url !== undefined && typeof health.url !== 'string') throw new Error('Deploy contract healthCheck.url must be a string.');
  if (health?.timeoutSeconds !== undefined && (!Number.isSafeInteger(health.timeoutSeconds) || Number(health.timeoutSeconds) <= 0)) {
    throw new Error('Deploy contract healthCheck.timeoutSeconds must be a positive integer.');
  }
  const entrypoints = isRecord(value.entrypoints) ? value.entrypoints : undefined;
  for (const name of ['web', 'api'] as const) {
    const endpoint = entrypoints?.[name];
    if (endpoint !== undefined && !isRecord(endpoint)) throw new Error(`Deploy contract entrypoints.${name} must be an object.`);
    if (isRecord(endpoint) && endpoint.baseUrl !== undefined && typeof endpoint.baseUrl !== 'string') {
      throw new Error(`Deploy contract entrypoints.${name}.baseUrl must be a string.`);
    }
  }
}

function overlayContract(detected: DeployContract, explicit: Record<string, unknown>): DeployContract {
  const app = mergeRecord(detected.app, explicit.app);
  const deploy = mergeRecord(detected.deploy, explicit.deploy);
  const entrypoints = mergeNestedRecord(detected.entrypoints, explicit.entrypoints);
  const healthCheck = explicit.healthCheck === undefined
    ? detected.healthCheck
    : mergeRecord(detected.healthCheck ?? {}, explicit.healthCheck);
  const project = mergeNestedRecord(detected.project ?? {}, explicit.project);
  const result: DeployContract = {
    ...detected,
    ...explicit,
    app: app as unknown as DeployContract['app'],
    deploy: deploy as unknown as DeployContract['deploy'],
    entrypoints: entrypoints as unknown as DeployContract['entrypoints'],
    project: project as unknown as DeployContract['project'],
    ...(healthCheck && Object.keys(healthCheck).length > 0 ? { healthCheck: healthCheck as unknown as NonNullable<DeployContract['healthCheck']> } : {}),
  } as DeployContract;
  result.app.repoRoot = detected.app.repoRoot;
  result.verificationGaps = detected.verificationGaps?.filter((gap) => !isResolvedGap(gap.code, result));
  return result;
}

function mergeRecord(base: Record<string, unknown>, overlay: unknown): Record<string, unknown> {
  return overlay === undefined ? structuredClone(base) : { ...structuredClone(base), ...(overlay as Record<string, unknown>) };
}

function mergeNestedRecord(base: Record<string, unknown>, overlay: unknown): Record<string, unknown> {
  const result = mergeRecord(base, overlay);
  if (!isRecord(overlay)) return result;
  for (const [key, value] of Object.entries(overlay)) {
    if (isRecord(value) && isRecord(base[key])) result[key] = mergeNestedRecord(base[key] as Record<string, unknown>, value);
  }
  return result;
}

function isResolvedGap(code: string, contract: DeployContract): boolean {
  if (code === 'health-check-unknown') return Boolean(contract.healthCheck?.url);
  if (code === 'web-entrypoint-unknown') return Boolean(contract.entrypoints.web?.baseUrl);
  if (code === 'api-entrypoint-unknown') return Boolean(contract.entrypoints.api?.baseUrl);
  return false;
}

function addGap(gaps: RepositoryScanGap[], gap: RepositoryScanGap): void {
  if (!gaps.some((item) => item.code === gap.code)) gaps.push(gap);
}

function sortGaps(gaps: RepositoryScanGap[]): RepositoryScanGap[] {
  return [...gaps].sort((left, right) => left.code.localeCompare(right.code) || left.detail.localeCompare(right.detail));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
