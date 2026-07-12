import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import type { DeployContract } from '../types.js';
import type { RepositoryScan, RepositoryScanGap } from '../scanners/repositoryScanner.js';

const MAX_CONTRACT_BYTES = 256 * 1024;
const MAX_YAML_ALIASES = 20;
const MAX_OBJECT_NODES = 2_000;
const MAX_OBJECT_DEPTH = 20;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const nonEmptyString = z.string().trim().min(1);
// These extension maps intentionally allow project-specific keys; every other contract object is strict.
const stringRecord = z.record(z.unknown());

const appSchema = z.object({
  name: nonEmptyString,
  repoRoot: nonEmptyString,
  languageHint: nonEmptyString.optional(),
}).strict();
const deploySchema = z.object({
  type: nonEmptyString,
  chartPath: nonEmptyString.optional(),
  valuesFile: nonEmptyString.optional(),
  namespacePrefix: nonEmptyString.optional(),
  localFallback: nonEmptyString.optional(),
}).strict();
const healthCheckSchema = z.object({
  url: nonEmptyString,
  timeoutSeconds: z.number().finite().int().positive(),
}).strict();
const endpointSchema = z.object({ baseUrl: nonEmptyString }).strict();
const entrypointsSchema = z.object({ web: endpointSchema.optional(), api: endpointSchema.optional() }).strict();
const detectedCommandSchema = z.object({
  name: z.enum(['lint', 'typecheck', 'build', 'unit', 'integration', 'e2e', 'dev']),
  bin: nonEmptyString,
  args: z.array(z.string()),
  cwd: z.string(),
  source: nonEmptyString,
}).strict();
const componentSchema = z.object({
  id: nonEmptyString,
  root: z.string(),
  role: z.enum(['web', 'api', 'worker', 'library', 'unknown']),
  runtime: nonEmptyString,
  framework: nonEmptyString.optional(),
}).strict();
const detectionSchema = z.object({
  enabled: z.boolean().optional(),
  confidenceThreshold: z.number().finite().min(0).max(1).optional(),
  overrides: stringRecord.optional(),
  packageManager: z.enum(['npm', 'pnpm', 'yarn', 'uv', 'pip', 'go', 'maven', 'gradle']).optional(),
  components: z.array(componentSchema).optional(),
  commands: z.array(detectedCommandSchema).optional(),
  relevantFiles: z.array(z.string()).optional(),
}).strict();
const projectSchema = z.object({ detection: detectionSchema.optional() }).strict();
const observabilitySchema = z.object({
  enabled: z.boolean().optional(),
  propagationHeaders: z.array(nonEmptyString).optional(),
  logQuery: stringRecord.optional(),
  traceQuery: stringRecord.optional(),
}).strict();
const dependencySchema = z.object({
  mode: z.enum(['mock', 'real']),
  provider: nonEmptyString.optional(),
  baseUrl: nonEmptyString.optional(),
  mappings: nonEmptyString.optional(),
}).strict();
const gapSchema = z.object({ code: nonEmptyString, detail: nonEmptyString }).strict();

const deployContractSchema: z.ZodType<DeployContract> = z.object({
  app: appSchema,
  deploy: deploySchema,
  healthCheck: healthCheckSchema.optional(),
  entrypoints: entrypointsSchema,
  project: projectSchema.optional(),
  verificationGaps: z.array(gapSchema).optional(),
  observability: observabilitySchema.optional(),
  dependencies: z.record(dependencySchema).optional(),
  seed: z.object({ command: nonEmptyString.optional() }).strict().optional(),
  test: stringRecord.optional(),
}).strict();

const explicitDetectionSchema = z.object({
  enabled: z.boolean().optional(),
  confidenceThreshold: z.number().finite().min(0).max(1).optional(),
  overrides: stringRecord.optional(),
}).strict();
const explicitOverlaySchema = z.object({
  app: appSchema.partial().optional(),
  deploy: deploySchema.partial().optional(),
  healthCheck: healthCheckSchema.optional(),
  entrypoints: entrypointsSchema.partial().optional(),
  project: z.object({ detection: explicitDetectionSchema.optional() }).strict().optional(),
  observability: observabilitySchema.optional(),
  dependencies: z.record(dependencySchema).optional(),
  seed: z.object({ command: nonEmptyString.optional() }).strict().optional(),
  test: stringRecord.optional(),
}).strict();
type ExplicitContractOverlay = z.infer<typeof explicitOverlaySchema>;

export async function resolveDeployContract(path: string, scan?: RepositoryScan): Promise<DeployContract> {
  if (!scan) return resolveLegacyContract(path);
  const detected = detectedContract(scan);
  if (path === 'auto') return detected;

  const parsed = await loadContractYaml(path, scan.rootDir);
  return overlayContract(detected, parseExplicitOverlay(parsed));
}

async function resolveLegacyContract(path: string): Promise<DeployContract> {
  const parsed = await parseYamlText(await readFile(path, 'utf8'));
  const contract = parseDeployContract(parsed);
  if (!contract.entrypoints.api?.baseUrl && !contract.entrypoints.web?.baseUrl) {
    throw new Error('Deploy contract requires entrypoints.api or entrypoints.web.');
  }
  return contract;
}

function detectedContract(scan: RepositoryScan): DeployContract {
  const gaps = [...scan.gaps];
  if (!scan.entrypoints.web && scan.components.some((component) => component.role === 'web')) {
    addGap(gaps, { code: 'web-entrypoint-unknown', detail: 'Web base URL requires explicit deployment configuration.' });
  }
  if (!scan.entrypoints.api && scan.components.some((component) => component.role === 'api')) {
    addGap(gaps, { code: 'api-entrypoint-unknown', detail: 'API base URL requires explicit deployment configuration.' });
  }
  addGap(gaps, { code: 'health-check-unknown', detail: 'Health check URL requires explicit deployment configuration.' });

  return parseDeployContract({
    app: { name: basename(scan.rootDir) || 'detected-project', repoRoot: scan.rootDir },
    deploy: { type: 'auto' },
    entrypoints: {
      ...(scan.entrypoints.web ? { web: { baseUrl: scan.entrypoints.web } } : {}),
      ...(scan.entrypoints.api ? { api: { baseUrl: scan.entrypoints.api } } : {}),
    },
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
  });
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
  return parseYamlText(await readFile(actual, 'utf8'));
}

async function parseYamlText(text: string): Promise<Record<string, unknown>> {
  if (Buffer.byteLength(text) > MAX_CONTRACT_BYTES) throw new Error('Deploy contract YAML exceeds the maximum size.');
  let parsed: unknown;
  try {
    parsed = YAML.parse(text, { maxAliasCount: MAX_YAML_ALIASES });
  } catch {
    throw new Error('Unable to parse deploy contract YAML.');
  }
  assertSafeYamlObject(parsed);
  if (!isRecord(parsed)) throw new Error('Deploy contract YAML must contain an object.');
  return parsed;
}

function parseExplicitOverlay(value: unknown): ExplicitContractOverlay {
  const parsed = explicitOverlaySchema.safeParse(value);
  if (!parsed.success) throw contractSchemaError(parsed.error);
  return parsed.data;
}

function parseDeployContract(value: unknown): DeployContract {
  const parsed = deployContractSchema.safeParse(value);
  if (!parsed.success) throw contractSchemaError(parsed.error);
  return parsed.data;
}

function contractSchemaError(error: z.ZodError): Error {
  const issues = error.issues
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.code === 'unrecognized_keys' ? 'unknown field' : issue.code}`)
    .join('; ');
  return new Error(`Invalid deploy contract schema: ${issues}`);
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

function overlayContract(detected: DeployContract, explicit: ExplicitContractOverlay): DeployContract {
  const projectDetection = explicit.project?.detection;
  const result = parseDeployContract({
    ...detected,
    ...explicit,
    app: { ...detected.app, ...explicit.app, repoRoot: detected.app.repoRoot },
    deploy: { ...detected.deploy, ...explicit.deploy },
    entrypoints: {
      ...detected.entrypoints,
      ...(explicit.entrypoints?.web ? { web: { ...detected.entrypoints.web, ...explicit.entrypoints.web } } : {}),
      ...(explicit.entrypoints?.api ? { api: { ...detected.entrypoints.api, ...explicit.entrypoints.api } } : {}),
    },
    project: {
      ...detected.project,
      detection: {
        ...detected.project?.detection,
        ...projectDetection,
      },
    },
  });
  return {
    ...result,
    verificationGaps: result.verificationGaps?.filter((gap) => !isResolvedGap(gap.code, result)),
  };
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
