import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import type { RepositoryScan } from '../scanners/repositoryScanner.js';
import {
  TEST_PLAN_SCHEMA,
  type CommandSpec,
  type GeneratedArtifact,
  type TestPlan,
  type TestPlanItem,
} from './testPlan.js';

export interface TestPlanPolicy {
  scan: RepositoryScan;
  baseRoot?: string;
  headRoot: string;
  browserMocks: 'allow' | 'deny';
  allowedEnvKeys: readonly string[];
}

const SHELL_BINS = new Set([
  'bash', 'cmd', 'cmd.exe', 'fish', 'powershell', 'powershell.exe', 'pwsh', 'sh', 'zsh',
]);
const CONTROL_OPERATOR = /[;&|<>`]/;
const INVALID_COMMAND_TEXT = /[\u0000\r\n]/;
const MANIFEST_BINS: ReadonlyArray<{ bin: string; manifests: readonly string[] }> = [
  { bin: 'node', manifests: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'] },
  { bin: 'npm', manifests: ['package.json', 'package-lock.json'] },
  { bin: 'npx', manifests: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'] },
  { bin: 'go', manifests: ['go.mod'] },
  { bin: 'uv', manifests: ['pyproject.toml', 'requirements.txt', 'uv.lock'] },
  { bin: 'pytest', manifests: ['pyproject.toml', 'requirements.txt', 'pytest.ini'] },
  { bin: 'mvn', manifests: ['pom.xml'] },
  { bin: 'gradle', manifests: ['build.gradle', 'build.gradle.kts', 'gradlew'] },
];

export function validateTestPlan(input: unknown, policy: TestPlanPolicy): TestPlan {
  assertPolicyShape(policy);
  const parsed = parseSchema(input);
  assertUniqueIds(parsed.items);
  assertUniqueArtifactPaths(parsed.generatedArtifacts);
  const allowedBins = deriveAllowedBins(policy.scan);
  for (const item of parsed.items) validateItem(item, policy, allowedBins);
  for (const artifact of parsed.generatedArtifacts) validateGeneratedPath(artifact.relativePath);
  return parsed;
}

function parseSchema(input: unknown): TestPlan {
  let result: ReturnType<typeof TEST_PLAN_SCHEMA.safeParse>;
  try {
    result = TEST_PLAN_SCHEMA.safeParse(input);
  } catch (error) {
    if (error instanceof Error && /^TestPlan /.test(error.message)) throw error;
    throw new Error('Invalid TestPlan schema: unsafe input.');
  }
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.join('.') || '<root>';
      return `${path}: ${issue.code === 'unrecognized_keys' ? 'unknown field' : issue.code}`;
    });
    throw new Error(`Invalid TestPlan schema: ${issues.join('; ')}`);
  }
  return result.data;
}

function assertPolicyShape(policy: TestPlanPolicy): void {
  if (!policy || typeof policy !== 'object') throw new Error('Invalid TestPlan policy.');
  const keys = Object.keys(policy as unknown as Record<string, unknown>);
  if (keys.some((key) => !['scan', 'baseRoot', 'headRoot', 'browserMocks', 'allowedEnvKeys'].includes(key))) {
    throw new Error('Invalid TestPlan policy: unknown policy field.');
  }
  if (policy.browserMocks !== 'allow' && policy.browserMocks !== 'deny') throw new Error('Invalid TestPlan policy.');
  if (!Array.isArray(policy.allowedEnvKeys)) throw new Error('Invalid TestPlan policy.');
}

function assertUniqueIds(items: readonly TestPlanItem[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) throw new Error('Invalid TestPlan: duplicate test plan ID.');
    seen.add(item.id);
  }
}

function assertUniqueArtifactPaths(artifacts: readonly GeneratedArtifact[]): void {
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    const normalized = normalizeGeneratedPath(artifact.relativePath);
    if (seen.has(normalized)) throw new Error('Invalid TestPlan: duplicate generated artifact path.');
    seen.add(normalized);
  }
}

function validateItem(item: TestPlanItem, policy: TestPlanPolicy, allowedBins: ReadonlySet<string>): void {
  if (item.risk.level === 'high' && item.evidence.length === 0) {
    throw new Error('Invalid TestPlan: every high-risk item requires machine evidence.');
  }
  if (item.comparison === 'base-head' && !policy.baseRoot) {
    throw new Error('Invalid TestPlan: base-head comparison requires an approved base root.');
  }
  switch (item.action.kind) {
    case 'native':
      validateCommand(item.action.command, item, policy, allowedBins);
      return;
    case 'http':
      validateHttpUrl(item.action.url);
      validateHeaders(item.action.headers);
      return;
    case 'browser':
      validateHttpUrl(item.action.baseUrl);
      if (item.action.routeMocks.length > 0 && policy.browserMocks !== 'allow') {
        throw new Error('Invalid TestPlan: browser route mocks are denied by policy.');
      }
      for (const route of item.action.routeMocks) validateHeaders(route.headers);
      if (item.action.start) validateCommand(item.action.start, item, policy, allowedBins);
      return;
    case 'mock':
      validateHttpUrl(item.action.journalUrl);
      validateSafeText(item.action.request.path, 'mock request path');
      return;
  }
}

function validateCommand(
  command: CommandSpec,
  item: TestPlanItem,
  policy: TestPlanPolicy,
  allowedBins: ReadonlySet<string>,
): void {
  const normalizedBin = command.bin.toLowerCase();
  if (SHELL_BINS.has(normalizedBin)) throw new Error('Invalid TestPlan: shell execution is forbidden.');
  if (command.bin.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/.test(command.bin)) {
    throw new Error('Invalid TestPlan: command binary is malformed.');
  }
  if (!allowedBins.has(command.bin)) throw new Error('Invalid TestPlan: command binary is not allowed by repository signals.');
  validateSafeText(command.bin, 'command binary');
  for (const argument of command.args) {
    validateSafeText(argument, 'command argument');
    if (argument === '-c' || argument.toLowerCase() === '/c') {
      throw new Error('Invalid TestPlan: interpreter command strings are forbidden.');
    }
  }
  for (const key of command.envKeys) {
    if (!policy.allowedEnvKeys.includes(key)) {
      throw new Error('Invalid TestPlan: environment key is not approved.');
    }
  }
  const roots = item.comparison === 'base-head'
    ? [policy.baseRoot as string, policy.headRoot]
    : [policy.headRoot];
  validateSafeText(command.cwd, 'command working directory');
  for (const root of roots) assertSafeWorkingDirectory(root, command.cwd);
}

function validateSafeText(value: string, label: string): void {
  if (INVALID_COMMAND_TEXT.test(value)) throw new Error(`Invalid TestPlan: ${label} contains forbidden control characters.`);
  if (CONTROL_OPERATOR.test(value)) throw new Error(`Invalid TestPlan: ${label} contains a control operator or redirect.`);
}

function validateHeaders(headers: Record<string, string> | undefined): void {
  if (!headers) return;
  for (const [name, value] of Object.entries(headers)) {
    if (!name || /[\u0000-\u001f\u007f:]/.test(name) || /[\u0000\r\n]/.test(value)) {
      throw new Error('Invalid TestPlan: HTTP header is malformed.');
    }
  }
}

function validateHttpUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid TestPlan: URL must be an absolute HTTP(S) URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Invalid TestPlan: URL must use HTTP(S).');
  }
  if (url.username || url.password) throw new Error('Invalid TestPlan: URL credentials are forbidden.');
  if (!url.hostname || /[\u0000-\u0020\u007f]/.test(value)) throw new Error('Invalid TestPlan: URL is malformed.');
}

function deriveAllowedBins(scan: RepositoryScan): ReadonlySet<string> {
  const bins = new Set<string>();
  for (const command of scan.commands) {
    if (isSafeDetectedBin(command.bin)) bins.add(command.bin);
  }
  const manifests = new Set(scan.relevantFiles.map((file) => basename(file.replaceAll('\\', '/'))));
  for (const signal of MANIFEST_BINS) {
    if (signal.manifests.some((manifest) => manifests.has(manifest))) bins.add(signal.bin);
  }
  return bins;
}

function isSafeDetectedBin(bin: string): boolean {
  return !SHELL_BINS.has(bin.toLowerCase())
    && !bin.startsWith('-')
    && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/.test(bin)
    && !CONTROL_OPERATOR.test(bin)
    && !INVALID_COMMAND_TEXT.test(bin);
}

function assertSafeWorkingDirectory(rootInput: string, cwd: string): void {
  if (INVALID_COMMAND_TEXT.test(cwd) || isAbsolute(cwd) || win32.isAbsolute(cwd)) {
    throw new Error('Invalid TestPlan: working directory must be repository-relative.');
  }
  const normalized = cwd.replaceAll('\\', '/');
  if (normalized.split('/').includes('..')) {
    throw new Error('Invalid TestPlan: working directory traversal is forbidden.');
  }
  let root: string;
  try {
    root = realpathSync(resolve(rootInput));
  } catch {
    throw new Error('Invalid TestPlan policy: approved workspace root is unavailable.');
  }
  const target = resolve(root, normalized || '.');
  if (!isInside(root, target)) throw new Error('Invalid TestPlan: working directory is outside approved roots.');

  const relativeTarget = relative(root, target);
  let current = root;
  for (const segment of relativeTarget.split(sep).filter(Boolean)) {
    current = resolve(current, segment);
    let status;
    try {
      status = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; // A missing descendant may be generated later.
      throw new Error('Invalid TestPlan: working directory could not be validated.');
    }
    if (status.isSymbolicLink()) {
      let linked: string;
      try {
        linked = realpathSync(current);
      } catch {
        throw new Error('Invalid TestPlan: working directory symlink is invalid.');
      }
      if (!isInside(root, linked)) throw new Error('Invalid TestPlan: working directory symlink is outside approved roots.');
    } else if (!status.isDirectory()) {
      throw new Error('Invalid TestPlan: working directory parent is not a directory.');
    }
  }
  if (existsSync(target) && !isInside(root, realpathSync(target))) {
    throw new Error('Invalid TestPlan: working directory is outside approved roots.');
  }
}

function validateGeneratedPath(relativePath: string): void {
  normalizeGeneratedPath(relativePath);
}

function normalizeGeneratedPath(value: string): string {
  if (!value || INVALID_COMMAND_TEXT.test(value) || isAbsolute(value) || win32.isAbsolute(value)) {
    throw new Error('Invalid TestPlan: generated artifact path must remain inside the generated directory.');
  }
  const normalized = value.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (segments.includes('..') || segments.includes('') || normalized === '.' || normalized.endsWith('/')) {
    throw new Error('Invalid TestPlan: generated artifact path must remain inside the generated directory.');
  }
  if (segments.includes('.diffguard-owner')) {
    throw new Error('Invalid TestPlan: generated artifact path is reserved.');
  }
  return segments.filter((segment) => segment !== '.').join('/');
}

function isInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}
