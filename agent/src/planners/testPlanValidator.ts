import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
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
  allowedOrigins: readonly string[];
  allowPrivateNetworkOrigins?: boolean;
}

const SHELL_BINS = new Set([
  'bash', 'cmd', 'cmd.exe', 'fish', 'powershell', 'powershell.exe', 'pwsh', 'sh', 'zsh',
]);
const CONTROL_OPERATOR = /[;&|<>`]/;
const INVALID_COMMAND_TEXT = /[\u0000\r\n]/;
const NODE_MANIFESTS = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
const DANGEROUS_NODE_FLAGS = ['-e', '--eval', '-p', '--print', '--require', '-r', '--import', '--loader', '--experimental-loader'];
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn']);
const EXACT_EXECUTORS = new Set(['vitest', 'jest', 'eslint', 'tsc', 'playwright']);
const ACTION_EVIDENCE: Readonly<Record<TestPlanItem['action']['kind'], ReadonlySet<string>>> = {
  native: new Set(['process-exit', 'process-output', 'native-exit', 'native-stdout']),
  http: new Set(['http-request', 'http-response', 'http-status', 'http-json']),
  browser: new Set(['browser-request', 'browser-screenshot', 'browser-trace', 'browser-dom']),
  mock: new Set(['mock-journal', 'mock-count', 'mock-body']),
};

export function validateTestPlan(input: unknown, policy: TestPlanPolicy): TestPlan {
  assertPolicyShape(policy);
  const parsed = parseSchema(input);
  assertUniqueIds(parsed.items);
  assertUniqueArtifactPaths(parsed.generatedArtifacts);
  const allowedOrigins = normalizeAllowedOrigins(policy);
  for (const item of parsed.items) validateItem(item, parsed.generatedArtifacts, policy, allowedOrigins);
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
  if (keys.some((key) => ![
    'scan', 'baseRoot', 'headRoot', 'browserMocks', 'allowedEnvKeys', 'allowedOrigins', 'allowPrivateNetworkOrigins',
  ].includes(key))) {
    throw new Error('Invalid TestPlan policy: unknown policy field.');
  }
  if (policy.browserMocks !== 'allow' && policy.browserMocks !== 'deny') throw new Error('Invalid TestPlan policy.');
  if (!Array.isArray(policy.allowedEnvKeys)) throw new Error('Invalid TestPlan policy.');
  if (!Array.isArray(policy.allowedOrigins)) throw new Error('Invalid TestPlan policy.');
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

function validateItem(
  item: TestPlanItem,
  generatedArtifacts: readonly GeneratedArtifact[],
  policy: TestPlanPolicy,
  allowedOrigins: ReadonlySet<string>,
): void {
  validateEvidence(item);
  if (item.risk.level === 'high' && item.evidence.length === 0) {
    throw new Error('Invalid TestPlan: every high-risk item requires machine evidence.');
  }
  if (item.comparison === 'base-head' && !policy.baseRoot) {
    throw new Error('Invalid TestPlan: base-head comparison requires an approved base root.');
  }
  switch (item.action.kind) {
    case 'native':
      validateCommand(item.action.command, item, generatedArtifacts, policy);
      return;
    case 'http':
      validateNetworkUrl(item.action.url, policy, allowedOrigins);
      validateHeaders(item.action.headers);
      return;
    case 'browser':
      validateNetworkUrl(item.action.baseUrl, policy, allowedOrigins);
      if (item.action.routeMocks.length > 0 && policy.browserMocks !== 'allow') {
        throw new Error('Invalid TestPlan: browser route mocks are denied by policy.');
      }
      for (const route of item.action.routeMocks) {
        validateRouteMock(route.urlPattern, allowedOrigins);
        validateHeaders(route.headers);
      }
      for (const step of item.action.steps) {
        if (step.op === 'goto') validateRelativeSameOriginPath(step.path, 'browser goto');
      }
      if (item.action.start) validateCommand(item.action.start, item, generatedArtifacts, policy);
      return;
    case 'mock':
      validateNetworkUrl(item.action.journalUrl, policy, allowedOrigins);
      validateRelativeSameOriginPath(item.action.request.path, 'mock request path');
      return;
  }
}

function validateCommand(
  command: CommandSpec,
  item: TestPlanItem,
  generatedArtifacts: readonly GeneratedArtifact[],
  policy: TestPlanPolicy,
): void {
  const normalizedBin = command.bin.toLowerCase();
  if (SHELL_BINS.has(normalizedBin)) throw new Error('Invalid TestPlan: shell execution is forbidden.');
  if (command.bin.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/.test(command.bin)) {
    throw new Error('Invalid TestPlan: command binary is malformed.');
  }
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
  validateExecutableCommand(command, generatedArtifacts, policy.scan);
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

function parseHttpUrl(value: string): URL {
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
  return url;
}

function validateExecutableCommand(
  command: CommandSpec,
  generatedArtifacts: readonly GeneratedArtifact[],
  scan: RepositoryScan,
): void {
  // This policy limits process shape. Task 8 must still sandbox the repository's
  // own untrusted test/build code from unrestricted filesystem, env, and network access.
  const bin = command.bin.toLowerCase();
  if (bin === 'node') {
    if (command.args.some(isDangerousNodeArgument)) {
      throw new Error('Invalid TestPlan: dangerous node evaluation or loader flags are forbidden.');
    }
    if (!hasManifest(scan, NODE_MANIFESTS) || command.args.length !== 1) {
      throw new Error('Invalid TestPlan: node is limited to one declared generated script.');
    }
    const script = normalizeCommandPath(command.args[0] as string);
    const generated = generatedArtifacts.some((artifact) => normalizeCommandPath(artifact.relativePath) === script
      && artifact.purpose === 'test'
      && /\.(?:cjs|mjs|js)$/.test(script));
    if (!generated) throw new Error('Invalid TestPlan: node is limited to a declared generated script.');
    return;
  }
  const lowerArgs = command.args.map((argument) => argument.toLowerCase());
  if (bin === 'npx' || (['npm', 'pnpm', 'yarn'].includes(bin) && lowerArgs.some((argument) => ['exec', 'x', 'dlx'].includes(argument)))) {
    throw new Error('Invalid TestPlan: arbitrary execution through package-manager exec is forbidden.');
  }
  if (bin === 'uv' && lowerArgs.includes('run')) {
    throw new Error('Invalid TestPlan: arbitrary execution through uv run is forbidden.');
  }
  if (bin === 'go' && lowerArgs.includes('run')) {
    throw new Error('Invalid TestPlan: arbitrary execution through go run is forbidden.');
  }
  if (['go', 'pytest', 'mvn', 'gradle'].includes(bin)) validateToolArgumentPaths(command.args);

  const exact = findExactDetectedCommand(command, scan.commands);
  if (exact) {
    if (PACKAGE_MANAGERS.has(bin)) {
      throw new Error('Invalid TestPlan: package-manager scripts are untrusted hidden commands and require the Task 8 sandbox.');
    }
    if (EXACT_EXECUTORS.has(bin) && isSafeExactExecutorArgv(bin, command.args)) return;
    if (bin === 'go' && isConservativeGoTest(command.args)) return;
    if (bin === 'pytest' && isConservativePytest(command.args)) return;
    if (bin === 'mvn' && isConservativeMavenTest(command.args)) return;
    if (bin === 'gradle' && isConservativeGradleTest(command.args)) return;
    throw new Error('Invalid TestPlan: scanned command uses an unsupported executor or verb.');
  }
  if (!isKnownCommandRoot(command.cwd, scan)) throw new Error('Invalid TestPlan: command cwd is not a detected component root.');
  if (bin === 'go' && hasManifest(scan, ['go.mod']) && isConservativeGoTest(command.args)) return;
  if (bin === 'pytest' && hasManifest(scan, ['pyproject.toml', 'requirements.txt', 'pytest.ini']) && isConservativePytest(command.args)) return;
  if (bin === 'mvn' && hasManifest(scan, ['pom.xml']) && isConservativeMavenTest(command.args)) return;
  if (bin === 'gradle' && hasManifest(scan, ['build.gradle', 'build.gradle.kts', 'gradlew']) && isConservativeGradleTest(command.args)) return;
  throw new Error('Invalid TestPlan: complete command is not allowed by repository command policy.');
}

function isDangerousNodeArgument(argument: string): boolean {
  const lower = argument.toLowerCase();
  return DANGEROUS_NODE_FLAGS.some((flag) => lower === flag
    || lower.startsWith(`${flag}=`)
    || ((flag === '-r' || flag === '-e' || flag === '-p') && lower.startsWith(flag) && lower.length > flag.length));
}

function findExactDetectedCommand(command: CommandSpec, detected: RepositoryScan['commands']): RepositoryScan['commands'][number] | undefined {
  return detected.find((candidate) => candidate.bin === command.bin
    && normalizeCommandPath(candidate.cwd) === normalizeCommandPath(command.cwd)
    && candidate.args.length === command.args.length
    && candidate.args.every((argument, index) => argument === command.args[index]));
}

function isSafeExactExecutorArgv(bin: string, args: readonly string[]): boolean {
  if (bin === 'eslint') return safeEslintArgs(args);
  if (bin === 'tsc') return safeTscArgs(args);
  if (bin === 'jest') return safeJestArgs(args);
  if (bin === 'vitest') return args[0] === 'run' && args.slice(1).every(isSafeTestPosition);
  if (bin === 'playwright') return safePlaywrightArgs(args);
  return false;
}

function safeEslintArgs(args: readonly string[]): boolean {
  const forbidden = /^(?:--fix(?:-dry-run)?|--output-file|-o|--cache(?:-location)?)(?:=|$)/;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (forbidden.test(argument)) return false;
    if (['--quiet', '--no-error-on-unmatched-pattern', '--no-warn-ignored'].includes(argument)) continue;
    if (argument === '--max-warnings') {
      if (!/^-?[0-9]+$/.test(args[++index] ?? '')) return false;
      continue;
    }
    if (argument === '--ext') {
      if (!/^\.[A-Za-z0-9]+(?:,\.[A-Za-z0-9]+)*$/.test(args[++index] ?? '')) return false;
      continue;
    }
    if (argument === '-c' || argument === '--config') {
      if (!isSafeRelativeToolPath(args[++index] ?? '')) return false;
      continue;
    }
    if (argument.startsWith('-') || !isSafeRelativeToolPath(argument)) return false;
  }
  return args.length > 0;
}

function safeTscArgs(args: readonly string[]): boolean {
  if (!args.includes('--noEmit')) return false;
  const forbidden = /^(?:--outDir|--outFile|--declarationDir|--tsBuildInfoFile|--generateTrace|--build|-b)(?:=|$)/;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (forbidden.test(argument)) return false;
    if (['--noEmit', '--pretty', '--skipLibCheck', '--strict'].includes(argument)) continue;
    if (argument === '-p' || argument === '--project') {
      if (!isSafeRelativeToolPath(args[++index] ?? '')) return false;
      continue;
    }
    return false;
  }
  return true;
}

function safeJestArgs(args: readonly string[]): boolean {
  const forbidden = /^(?:-u|--updateSnapshot|--outputFile|--json)(?:=|$)/;
  return args.every((argument) => !forbidden.test(argument)
    && (['--runInBand', '--ci', '--passWithNoTests'].includes(argument) || isSafeTestPosition(argument)));
}

function safePlaywrightArgs(args: readonly string[]): boolean {
  if (args[0] !== 'test') return false;
  const forbidden = /^(?:--update-snapshots|--output|--reporter)(?:=|$)/;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index] as string;
    if (forbidden.test(argument)) return false;
    if (argument === '--headed') continue;
    if (argument === '--config') {
      if (!isSafeRelativeToolPath(args[++index] ?? '')) return false;
      continue;
    }
    if (argument.startsWith('-') || !isSafeRelativeToolPath(argument)) return false;
  }
  return true;
}

function isSafeTestPosition(value: string): boolean {
  return !value.startsWith('-') && isSafeRelativeToolPath(value);
}

function isSafeRelativeToolPath(value: string): boolean {
  const normalized = value.replaceAll('\\', '/');
  return Boolean(value) && !isAbsolute(value) && !win32.isAbsolute(value)
    && !/(^|\/)\.\.($|\/)/.test(normalized) && !/[\u0000\r\n]/.test(value);
}

function validateToolArgumentPaths(args: readonly string[]): void {
  for (const argument of args) {
    const normalized = argument.replaceAll('\\', '/');
    if (isAbsolute(argument) || win32.isAbsolute(argument) || /(^|[=/:])\.\.($|[=/:])/.test(normalized) || /[\u0000\r\n]/.test(argument)) {
      throw new Error('Invalid TestPlan: tool argument path traversal is forbidden.');
    }
  }
}

function isKnownCommandRoot(cwd: string, scan: RepositoryScan): boolean {
  const normalized = normalizeCommandPath(cwd);
  return normalized === '.'
    || scan.components.some((component) => normalizeCommandPath(component.root) === normalized)
    || scan.commands.some((command) => normalizeCommandPath(command.cwd) === normalized);
}

function hasManifest(scan: RepositoryScan, names: readonly string[]): boolean {
  const manifests = new Set(scan.relevantFiles.map((file) => basename(file.replaceAll('\\', '/'))));
  return names.some((name) => manifests.has(name));
}

function normalizeCommandPath(value: string): string {
  const normalized = value.replaceAll('\\', '/').split('/').filter((segment) => segment && segment !== '.');
  if (normalized.includes('..') || isAbsolute(value) || win32.isAbsolute(value)) return '<invalid>';
  return normalized.join('/') || '.';
}

function isConservativeGoTest(args: readonly string[]): boolean {
  if (args[0] !== 'test') return false;
  return args.slice(1).every((argument) => /^(?:\.\/?(?:\.\.\.)?|[A-Za-z0-9_./-]+|-(?:race|short|v)|-(?:run|count|timeout)=[A-Za-z0-9_./^$*+?=:-]+)$/.test(argument));
}

function isConservativePytest(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  return args.every((argument) => /^(?:-q|-v|-x|--disable-warnings|--maxfail=[0-9]+|--tb=(?:auto|long|short|line|native|no)|(?:[A-Za-z0-9_.-]+\/)*(?:tests?|test_[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+_test)(?:\.py)?(?:::[A-Za-z0-9_\[\].-]+)*)$/.test(argument));
}

function isConservativeMavenTest(args: readonly string[]): boolean {
  return args.includes('test') && args.every((argument) => argument === 'test' || ['-q', '-B', '--batch-mode', '-e'].includes(argument));
}

function isConservativeGradleTest(args: readonly string[]): boolean {
  let hasTest = false;
  for (const argument of args) {
    if (argument === 'test' || /^:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*:test$/.test(argument)) {
      hasTest = true;
      continue;
    }
    if (!['--no-daemon', '--stacktrace', '--info'].includes(argument) && !/^--warning-mode=(?:all|fail|summary|none)$/.test(argument)) return false;
  }
  return hasTest;
}

function normalizeAllowedOrigins(policy: TestPlanPolicy): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const configured of policy.allowedOrigins) {
    const url = parseHttpUrl(configured);
    if (url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid TestPlan policy: allowedOrigins must contain origins only.');
    if (isPrivateNetworkHost(url.hostname) && !policy.allowPrivateNetworkOrigins) {
      throw new Error('Invalid TestPlan policy: private, link-local, and metadata origins require explicit private-network approval.');
    }
    origins.add(url.origin);
  }
  return origins;
}

function validateNetworkUrl(value: string, policy: TestPlanPolicy, allowedOrigins: ReadonlySet<string>): void {
  const url = parseHttpUrl(value);
  if (isPrivateNetworkHost(url.hostname) && !policy.allowPrivateNetworkOrigins) {
    throw new Error('Invalid TestPlan: private, link-local, and metadata network targets are forbidden.');
  }
  if (!allowedOrigins.has(url.origin)) throw new Error('Invalid TestPlan: network origin is not allowed by policy.');
  // Static validation cannot prevent DNS rebinding or redirect pivots. Task 8
  // must resolve and re-check every destination and every redirect hop at execution time.
}

function isPrivateNetworkHost(rawHostname: string): boolean {
  const hostname = rawHostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  const family = isIP(hostname);
  if (family === 6) {
    const words = parseIpv6Words(hostname);
    if (!words) return true;
    if (words.every((word) => word === 0)) return true;
    if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return true;
    const firstWord = words[0] ?? 0;
    if ((firstWord & 0xfe00) === 0xfc00 || (firstWord & 0xffc0) === 0xfe80) return true;
    if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
      return isPrivateIpv4([
        (words[6] as number) >> 8,
        (words[6] as number) & 0xff,
        (words[7] as number) >> 8,
        (words[7] as number) & 0xff,
      ]);
    }
    return false;
  }
  if (family !== 4) return false;
  return isPrivateIpv4(hostname.split('.').map(Number));
}

function isPrivateIpv4(parts: number[]): boolean {
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [first = -1, second = -1] = parts;
  return first === 0 || first === 10 || first === 127 || first === 169 && second === 254
    || first === 172 && second >= 16 && second <= 31
    || first === 192 && second === 168
    || first === 100 && second >= 64 && second <= 127;
}

function parseIpv6Words(address: string): number[] | undefined {
  const halves = address.split('::');
  if (halves.length > 2) return undefined;
  const left = parseIpv6Side(halves[0] ?? '');
  const right = parseIpv6Side(halves[1] ?? '');
  if (!left || !right) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const omitted = 8 - left.length - right.length;
  if (omitted < 1) return undefined;
  return [...left, ...Array.from({ length: omitted }, () => 0), ...right];
}

function parseIpv6Side(side: string): number[] | undefined {
  if (!side) return [];
  const result: number[] = [];
  for (const token of side.split(':')) {
    if (token.includes('.')) {
      const ipv4 = token.split('.').map(Number);
      if (ipv4.length !== 4 || ipv4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined;
      result.push(((ipv4[0] as number) << 8) | (ipv4[1] as number), ((ipv4[2] as number) << 8) | (ipv4[3] as number));
    } else {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return undefined;
      result.push(Number.parseInt(token, 16));
    }
  }
  return result;
}

function validateRelativeSameOriginPath(value: string, label: string): void {
  if (!value.startsWith('/') || value.startsWith('//') || /[\u0000\r\n]/.test(value)) {
    throw new Error(`Invalid TestPlan: ${label} must be a relative same-origin path.`);
  }
  const parsed = new URL(value, 'https://relative.invalid');
  if (parsed.origin !== 'https://relative.invalid') throw new Error(`Invalid TestPlan: ${label} must be a relative same-origin path.`);
}

function validateRouteMock(pattern: string, allowedOrigins: ReadonlySet<string>): void {
  const origin = [...allowedOrigins].find((candidate) => pattern.startsWith(`${candidate}/`));
  if (!origin) throw new Error('Invalid TestPlan: route mock origin is not allowed.');
  const path = pattern.slice(origin.length);
  const concrete = path.replaceAll('*', '');
  if (path === '/' || path.startsWith('//') || concrete === '/' || concrete.split(/[?#]/)[0]?.split('/').filter(Boolean).length === 0) {
    throw new Error('Invalid TestPlan: route mock must use a specific non-root path and cannot be a catch-all.');
  }
}

function validateEvidence(item: TestPlanItem): void {
  const compatible = ACTION_EVIDENCE[item.action.kind];
  for (const requirement of item.evidence) {
    const kind = typeof requirement === 'string' ? requirement : requirement.kind;
    if (!compatible.has(kind)) throw new Error('Invalid TestPlan: evidence is incompatible with the selected action.');
  }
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
