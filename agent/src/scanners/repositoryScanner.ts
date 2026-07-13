import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { parse as parseToml } from 'smol-toml';
import { readBoundedRegularFile, SafeFileReadError } from '../fs/safeFileReader.js';

export type DetectedCommandName = 'lint' | 'typecheck' | 'build' | 'unit' | 'integration' | 'e2e' | 'dev';
export type DetectedPackageManager = 'npm' | 'pnpm' | 'yarn' | 'uv' | 'pip' | 'go' | 'maven' | 'gradle';

export interface DetectedCommand {
  name: DetectedCommandName;
  bin: string;
  args: string[];
  cwd: string;
  source: string;
}

export interface RepositoryComponent {
  id: string;
  root: string;
  role: 'web' | 'api' | 'worker' | 'library' | 'unknown';
  runtime: string;
  framework?: string;
}

export interface RepositoryScanGap {
  code: string;
  detail: string;
}

export interface RepositoryScan {
  rootDir: string;
  packageManager?: DetectedPackageManager;
  components: RepositoryComponent[];
  commands: DetectedCommand[];
  entrypoints: { web?: string; api?: string };
  relevantFiles: string[];
  gaps: RepositoryScanGap[];
}

export interface ScanRepositoryInput {
  rootDir: string;
  changedPaths: string[];
}

const KNOWN_FILES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'pyproject.toml',
  'requirements.txt',
  'uv.lock',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'gradlew',
  'vite.config.ts',
  'vite.config.js',
  'playwright.config.ts',
  'playwright.config.js',
  'vitest.config.ts',
  'jest.config.js',
  'pytest.ini',
] as const;
export const REPOSITORY_SCAN_LIMITS = Object.freeze({
  rawChangedPaths: 512,
  changedPaths: 128,
  candidateDirectories: 64,
  manifestCandidates: 512,
  manifestBytes: 256 * 1024,
  aggregateManifestBytes: 512 * 1024,
  relevantFiles: 40,
  pathCharacters: 4_096,
  pathSegments: 64,
});
const LEADING_ENV_ASSIGNMENT = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\+)?=/;
const ENV_ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*(?:\+)?=/;
const UNSAFE_UNQUOTED_SHELL = new Set(['|', '&', ';', '<', '>', '`', '(', ')', '$', '*', '?', '#', '~', '[', ']', '{', '}', '!', '%', '^']);
const UNSAFE_SEGMENT = /[\u0000\r\n]/;
const SHELL_LAUNCHERS = new Set([
  ':', '.', '[', '[[',
  'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen',
  'complete', 'compopt', 'continue', 'declare', 'dirs', 'disown', 'echo', 'enable',
  'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts', 'hash', 'help',
  'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile', 'popd', 'printf',
  'pushd', 'pwd', 'read', 'readonly', 'return', 'set', 'shift', 'shopt', 'source',
  'suspend', 'test', 'times', 'trap', 'true', 'type', 'typeset', 'ulimit', 'umask',
  'unalias', 'unset', 'wait',
  'if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'for', 'select', 'while',
  'until', 'do', 'done', 'in', 'function', 'time', 'coproc',
  'bash', 'cmd', 'cmd.exe', 'cross-env', 'doas', 'env', 'fish', 'nice', 'nohup',
  'powershell', 'powershell.exe', 'pwsh', 'sh', 'sudo', 'timeout', 'zsh',
]);
const pomParser = new XMLParser({
  processEntities: false,
  htmlEntities: false,
  maxNestedTags: 64,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  ignoreAttributes: true,
});

interface CandidateFile {
  absolute: string;
  relative: string;
  name: string;
  contents: string;
}

export async function scanRepository(input: ScanRepositoryInput): Promise<RepositoryScan> {
  if (input.changedPaths.length > REPOSITORY_SCAN_LIMITS.rawChangedPaths) {
    throw new Error('Repository scan raw changed path limit exceeded.');
  }
  for (const path of input.changedPaths) validateRelativeInput(path);
  const rootDir = await realpath(resolve(input.rootDir));
  const gaps: RepositoryScanGap[] = [];
  const allChangedPaths = [...new Set(input.changedPaths)].sort(compareCodeUnits);
  const changedPaths = allChangedPaths.slice(0, REPOSITORY_SCAN_LIMITS.changedPaths);
  if (allChangedPaths.length > changedPaths.length) {
    gaps.push({
      code: 'changed-paths-truncated',
      detail: `Changed-path scanning is limited to the first ${REPOSITORY_SCAN_LIMITS.changedPaths} sorted unique paths.`,
    });
  }
  const candidateDirectories = new Set<string>(['']);

  let directoryExpansionTruncated = false;
  changedPathLoop:
  for (const path of changedPaths) {
    await assertExistingPrefixInsideRoot(rootDir, path);
    const ancestors: string[] = [];
    let current = dirname(path);
    while (current !== '.' && current !== '') {
      ancestors.push(normalizeRelative(current));
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const ancestor of ancestors.reverse()) {
      if (candidateDirectories.has(ancestor)) continue;
      if (candidateDirectories.size >= REPOSITORY_SCAN_LIMITS.candidateDirectories) {
        directoryExpansionTruncated = true;
        break changedPathLoop;
      }
      candidateDirectories.add(ancestor);
    }
  }
  if (directoryExpansionTruncated) {
    gaps.push({
      code: 'candidate-directories-truncated',
      detail: `Manifest ancestor expansion is limited to ${REPOSITORY_SCAN_LIMITS.candidateDirectories} sorted deterministic directories.`,
    });
  }

  const candidates: CandidateFile[] = [];
  const candidatePaths: string[] = [];
  let manifestExpansionTruncated = false;
  candidatePathLoop:
  for (const directory of [...candidateDirectories].sort(compareCandidateDirectories)) {
    for (const name of KNOWN_FILES) {
      if (candidatePaths.length >= REPOSITORY_SCAN_LIMITS.manifestCandidates) {
        manifestExpansionTruncated = true;
        break candidatePathLoop;
      }
      candidatePaths.push(directory ? `${directory}/${name}` : name);
    }
  }
  if (manifestExpansionTruncated) {
    gaps.push({
      code: 'manifest-candidates-truncated',
      detail: `Manifest probing is limited to ${REPOSITORY_SCAN_LIMITS.manifestCandidates} deterministically ordered candidate paths.`,
    });
  }
  let aggregateManifestBytes = 0;
  for (const relativePath of candidatePaths) {
    const read = await readKnownFile(
      rootDir,
      relativePath,
      REPOSITORY_SCAN_LIMITS.aggregateManifestBytes - aggregateManifestBytes,
      gaps,
    );
    aggregateManifestBytes += read.bytesRead;
    if (read.candidate) candidates.push(read.candidate);
  }

  const packageManager = detectPackageManager(candidates);
  const components: RepositoryComponent[] = [];
  const commands: DetectedCommand[] = [];
  for (const candidate of candidates) {
    switch (candidate.name) {
      case 'package.json':
        parsePackage(candidate, packageManager ?? 'npm', components, commands, gaps);
        break;
      case 'pyproject.toml':
        parsePyproject(candidate, components, gaps);
        break;
      case 'requirements.txt':
        addComponent(components, componentFor(candidate, 'python', 'unknown'));
        break;
      case 'go.mod':
        parseGoMod(candidate, components, commands, gaps);
        break;
      case 'pom.xml':
        parsePom(candidate, components, commands, gaps);
        break;
      case 'build.gradle':
      case 'build.gradle.kts':
        addComponent(components, componentFor(candidate, 'jvm', 'unknown'));
        addCommand(commands, detected(candidate, 'build', 'gradle', ['build']));
        addCommand(commands, detected(candidate, 'unit', 'gradle', ['test']));
        break;
      default:
        break;
    }
  }

  const relevant = new Set(candidates.map((candidate) => candidate.relative));
  let oversizedRelevant = false;
  for (const changedPath of changedPaths) {
    const file = await inspectRelevantFile(rootDir, changedPath);
    if (file === 'oversized') oversizedRelevant = true;
    else if (file) relevant.add(file);
  }
  const allRelevant = [...relevant].sort(compareCodeUnits);
  if (allRelevant.length > REPOSITORY_SCAN_LIMITS.relevantFiles || oversizedRelevant) {
    gaps.push({
      code: 'relevant-files-truncated',
      detail: `Relevant file context is limited to ${REPOSITORY_SCAN_LIMITS.relevantFiles} files of at most 256 KiB each.`,
    });
  }

  components.sort(compareComponents);
  commands.sort(compareCommands);
  const entrypoints: RepositoryScan['entrypoints'] = {};
  if (components.some((component) => component.role === 'web')) {
    gaps.push({ code: 'web-entrypoint-unknown', detail: 'Web base URL could not be detected from bounded repository signals.' });
  }
  if (components.some((component) => component.role === 'api')) {
    gaps.push({ code: 'api-entrypoint-unknown', detail: 'API base URL could not be detected from bounded repository signals.' });
  }
  if (components.length === 0) {
    gaps.push({ code: 'component-unknown', detail: 'No supported component manifest was found in changed-path ancestors.' });
  }

  return {
    rootDir,
    ...(packageManager ? { packageManager } : {}),
    components,
    commands,
    entrypoints,
    relevantFiles: allRelevant.slice(0, REPOSITORY_SCAN_LIMITS.relevantFiles),
    gaps: deduplicateGaps(gaps),
  };
}

function validateRelativeInput(path: string): void {
  if (typeof path !== 'string' || !path || path.length > REPOSITORY_SCAN_LIMITS.pathCharacters) {
    throw new Error('Repository changed path must be a bounded non-empty string.');
  }
  if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')) {
    throw new Error('Repository changed path must be a non-empty relative path.');
  }
  if (path.includes('\\')) throw new Error('Repository changed path must use normalized relative path separators.');
  const segments = path.split('/');
  if (segments.length > REPOSITORY_SCAN_LIMITS.pathSegments) {
    throw new Error('Repository changed path exceeds the bounded path shape.');
  }
  if (segments.some((segment) => segment === '..')) throw new Error('Repository changed path traversal is forbidden.');
  if (segments.some((segment) => segment === '' || segment === '.' || UNSAFE_SEGMENT.test(segment))) {
    throw new Error('Repository changed path is not normalized.');
  }
}

async function assertExistingPrefixInsideRoot(rootDir: string, relativePath: string): Promise<void> {
  let candidate = resolve(rootDir, relativePath);
  assertLexicallyInside(rootDir, candidate);
  while (candidate !== rootDir) {
    try {
      const actual = await realpath(candidate);
      assertReallyInside(rootDir, actual);
      return;
    } catch (error) {
      if (!isMissing(error)) throw error;
      candidate = dirname(candidate);
    }
  }
}

async function readKnownFile(
  rootDir: string,
  relativePath: string,
  remainingAggregateBytes: number,
  gaps: RepositoryScanGap[],
): Promise<{ candidate?: CandidateFile; bytesRead: number }> {
  const absolute = resolve(rootDir, relativePath);
  assertLexicallyInside(rootDir, absolute);
  try {
    const readLimit = Math.min(REPOSITORY_SCAN_LIMITS.manifestBytes, Math.max(0, remainingAggregateBytes));
    const read = await readBoundedRegularFile({ path: absolute, approvedRoot: rootDir, maxBytes: readLimit });
    return {
      candidate: { absolute: read.realPath, relative: relativePath, name: basename(relativePath), contents: read.text },
      bytesRead: read.bytesRead,
    };
  } catch (error) {
    if (isMissing(error)) return { bytesRead: 0 };
    if (error instanceof SafeFileReadError && error.reason === 'too-large') {
      if (remainingAggregateBytes < REPOSITORY_SCAN_LIMITS.manifestBytes) {
        gaps.push({
          code: 'manifest-bytes-truncated',
          detail: `Manifest content scanning is limited to ${REPOSITORY_SCAN_LIMITS.aggregateManifestBytes} aggregate bytes.`,
        });
      } else {
        gaps.push({ code: 'manifest-too-large', detail: `Manifest ${relativePath} exceeds the bounded scan size.` });
      }
      return { bytesRead: 0 };
    }
    if (error instanceof SafeFileReadError && error.reason === 'not-regular') {
      gaps.push({ code: 'manifest-not-regular', detail: `Manifest candidate ${relativePath} is not a regular file.` });
      return { bytesRead: 0 };
    }
    if (error instanceof SafeFileReadError && error.reason === 'symbolic-link') {
      throw new Error('Repository scan refuses symbolic link manifest candidates.');
    }
    throw error;
  }
}

async function inspectRelevantFile(rootDir: string, relativePath: string): Promise<string | 'oversized' | undefined> {
  const absolute = resolve(rootDir, relativePath);
  assertLexicallyInside(rootDir, absolute);
  try {
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) throw new Error('Repository scan refuses symbolic link relevant files.');
    if (!metadata.isFile()) return undefined;
    const actual = await realpath(absolute);
    assertReallyInside(rootDir, actual);
    return metadata.size <= REPOSITORY_SCAN_LIMITS.manifestBytes ? relativePath : 'oversized';
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function detectPackageManager(files: CandidateFile[]): DetectedPackageManager | undefined {
  const names = new Set(files.map((file) => file.name));
  if (names.has('pnpm-lock.yaml')) return 'pnpm';
  if (names.has('yarn.lock')) return 'yarn';
  if (names.has('package-lock.json') || names.has('package.json')) return 'npm';
  if (names.has('uv.lock')) return 'uv';
  if (names.has('pyproject.toml') || names.has('requirements.txt')) return 'pip';
  if (names.has('go.mod')) return 'go';
  if (names.has('pom.xml')) return 'maven';
  if (names.has('build.gradle') || names.has('build.gradle.kts') || names.has('gradlew')) return 'gradle';
  return undefined;
}

function parsePackage(
  candidate: CandidateFile,
  packageManager: DetectedPackageManager,
  components: RepositoryComponent[],
  commands: DetectedCommand[],
  gaps: RepositoryScanGap[],
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.contents);
  } catch {
    malformedGap(gaps, candidate.relative);
    return;
  }
  if (!isRecord(parsed)) {
    malformedGap(gaps, candidate.relative);
    return;
  }
  const dependencies = { ...recordOfStrings(parsed.dependencies), ...recordOfStrings(parsed.devDependencies) };
  const framework = detectJsFramework(dependencies);
  const apiFramework = detectApiFramework(dependencies);
  const role = framework ? 'web' : apiFramework ? 'api' : 'unknown';
  const engines = recordOfStrings(parsed.engines);
  const runtime = engines.node ? `node ${engines.node}` : 'node';
  const root = directoryOf(candidate.relative);
  const id = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : root || basename(dirname(candidate.absolute));
  addComponent(components, {
    id,
    root,
    role,
    runtime,
    ...((framework ?? apiFramework) ? { framework: framework ?? apiFramework } : {}),
  });

  const scripts = recordOfStrings(parsed.scripts);
  for (const [scriptName, script] of Object.entries(scripts).sort(([left], [right]) => compareCodeUnits(left, right))) {
    const commandName = classifyScript(scriptName);
    if (!commandName || commandName === 'dev') continue;
    const direct = parseSingleCommand(script);
    const fallbackBin = packageManager === 'pnpm' || packageManager === 'yarn' ? packageManager : 'npm';
    addCommand(commands, {
      name: commandName,
      ...(direct ?? { bin: fallbackBin, args: ['run', scriptName] }),
      cwd: root,
      source: `${candidate.relative}#scripts.${scriptName}`,
    });
  }
}

function parsePyproject(candidate: CandidateFile, components: RepositoryComponent[], gaps: RepositoryScanGap[]): void {
  let parsed: unknown;
  try {
    parsed = parseToml(candidate.contents, { maxDepth: 20 });
  } catch {
    malformedGap(gaps, candidate.relative);
    return;
  }
  if (!isRecord(parsed)) {
    malformedGap(gaps, candidate.relative);
    return;
  }
  const root = directoryOf(candidate.relative);
  const project = isRecord(parsed.project) ? parsed.project : undefined;
  const tool = isRecord(parsed.tool) ? parsed.tool : undefined;
  const poetry = isRecord(tool?.poetry) ? tool.poetry : undefined;
  const projectName = stringValue(project?.name) ?? stringValue(poetry?.name);
  const dependencies = [
    ...stringArray(project?.dependencies),
    ...Object.keys(isRecord(poetry?.dependencies) ? poetry.dependencies : {}).filter((name) => name.toLowerCase() !== 'python'),
  ];
  const framework = detectPythonFramework(dependencies);
  addComponent(components, {
    id: projectName ?? (root || basename(dirname(candidate.absolute))),
    root,
    role: framework ? 'api' : 'unknown',
    runtime: 'python',
    ...(framework ? { framework } : {}),
  });
}

function parseGoMod(
  candidate: CandidateFile,
  components: RepositoryComponent[],
  commands: DetectedCommand[],
  gaps: RepositoryScanGap[],
): void {
  const moduleName = candidate.contents.match(/^\s*module\s+(\S+)\s*$/m)?.[1];
  if (!moduleName) {
    malformedGap(gaps, candidate.relative);
    return;
  }
  const version = candidate.contents.match(/^\s*go\s+(\S+)\s*$/m)?.[1];
  addComponent(components, {
    id: moduleName,
    root: directoryOf(candidate.relative),
    role: 'unknown',
    runtime: version ? `go ${version}` : 'go',
  });
  addCommand(commands, detected(candidate, 'unit', 'go', ['test', './...']));
}

function parsePom(
  candidate: CandidateFile,
  components: RepositoryComponent[],
  commands: DetectedCommand[],
  gaps: RepositoryScanGap[],
): void {
  let parsed: unknown;
  try {
    if (/<!DOCTYPE|<!ENTITY/i.test(candidate.contents)) throw new Error('XML document types and entities are disabled.');
    parsed = pomParser.parse(candidate.contents, true);
  } catch {
    malformedGap(gaps, candidate.relative);
    return;
  }
  const project = isRecord(parsed) && isRecord(parsed.project) ? parsed.project : undefined;
  if (!project) {
    malformedGap(gaps, candidate.relative);
    return;
  }
  const artifact = stringValue(project.artifactId);
  const dependenciesNode = isRecord(project.dependencies) ? project.dependencies.dependency : undefined;
  const dependencies = (Array.isArray(dependenciesNode) ? dependenciesNode : [dependenciesNode]).filter(isRecord);
  const framework = dependencies.some((dependency) => {
    const group = stringValue(dependency.groupId)?.toLowerCase() ?? '';
    const dependencyArtifact = stringValue(dependency.artifactId)?.toLowerCase() ?? '';
    return group.startsWith('org.springframework') || dependencyArtifact.startsWith('spring-boot');
  }) ? 'spring-boot' : undefined;
  addComponent(components, {
    id: artifact ?? (directoryOf(candidate.relative) || basename(dirname(candidate.absolute))),
    root: directoryOf(candidate.relative),
    role: framework ? 'api' : 'unknown',
    runtime: 'jvm',
    ...(framework ? { framework } : {}),
  });
  addCommand(commands, detected(candidate, 'build', 'mvn', ['package']));
  addCommand(commands, detected(candidate, 'unit', 'mvn', ['test']));
}

function componentFor(candidate: CandidateFile, runtime: string, role: RepositoryComponent['role']): RepositoryComponent {
  const root = directoryOf(candidate.relative);
  return { id: root || basename(dirname(candidate.absolute)), root, role, runtime };
}

function detected(candidate: CandidateFile, name: DetectedCommandName, bin: string, args: string[]): DetectedCommand {
  return { name, bin, args, cwd: directoryOf(candidate.relative), source: candidate.relative };
}

function detectJsFramework(dependencies: Record<string, string>): string | undefined {
  if ('vue' in dependencies || '@blueking/cli-service' in dependencies) return 'vue';
  if ('next' in dependencies) return 'next';
  if ('react' in dependencies) return 'react';
  if ('@angular/core' in dependencies) return 'angular';
  return undefined;
}

function detectApiFramework(dependencies: Record<string, string>): string | undefined {
  for (const framework of ['fastify', 'express', 'koa', '@nestjs/core']) {
    if (framework in dependencies) return framework === '@nestjs/core' ? 'nestjs' : framework;
  }
  return undefined;
}

function classifyScript(name: string): DetectedCommandName | undefined {
  const normalized = name.toLowerCase();
  if (normalized === 'lint') return 'lint';
  if (normalized === 'typecheck' || normalized === 'type-check') return 'typecheck';
  if (normalized === 'build') return 'build';
  if (normalized === 'test' || normalized === 'unit' || normalized === 'test:unit') return 'unit';
  if (normalized === 'integration' || normalized === 'test:integration') return 'integration';
  if (normalized === 'e2e' || normalized === 'test:e2e') return 'e2e';
  if (normalized === 'dev' || normalized === 'start') return 'dev';
  return undefined;
}

function parseSingleCommand(script: string): Pick<DetectedCommand, 'bin' | 'args'> | undefined {
  const trimmed = script.trim();
  if (!trimmed || hasUnsafeShellSyntax(trimmed)) return undefined;
  const tokens: string[] = [];
  let current = '';
  let tokenStarted = false;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < trimmed.length; index += 1) {
    const character = trimmed[index] as string;
    if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      tokenStarted = true;
    }
    else if (/\s/.test(character)) {
      if (tokenStarted) {
        tokens.push(current);
        current = '';
        tokenStarted = false;
      }
    } else {
      current += character;
      tokenStarted = true;
    }
  }
  if (quote) return undefined;
  if (tokenStarted) tokens.push(current);
  const [bin, ...args] = tokens;
  if (!bin || bin.startsWith('-') || bin.includes('/') || bin.includes('\\')) return undefined;
  if (SHELL_LAUNCHERS.has(bin.toLowerCase()) || ENV_ASSIGNMENT_WORD.test(bin)) return undefined;
  if ([bin, ...args].some((token) => UNSAFE_SEGMENT.test(token))) return undefined;
  return { bin, args };
}

function hasUnsafeShellSyntax(script: string): boolean {
  if (LEADING_ENV_ASSIGNMENT.test(script)) return true;
  let quote: '"' | "'" | undefined;
  for (const character of script) {
    if (character === '\n' || character === '\r' || character === '\u0000') return true;
    if (quote) {
      if (character === quote) quote = undefined;
      else if (quote === '"' && (character === '$' || character === '`' || character === '\\' || character === '!' || character === '%')) return true;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === '\\' || UNSAFE_UNQUOTED_SHELL.has(character)) return true;
  }
  return Boolean(quote);
}

function recordOfStrings(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformedGap(gaps: RepositoryScanGap[], relativePath: string): void {
  gaps.push({ code: 'manifest-parse-failed', detail: `Unable to parse supported manifest ${relativePath}.` });
}

function addComponent(components: RepositoryComponent[], component: RepositoryComponent): void {
  const existing = components.findIndex((item) => item.root === component.root && item.runtime === component.runtime);
  if (existing === -1) components.push(component);
}

function addCommand(commands: DetectedCommand[], command: DetectedCommand): void {
  if (!commands.some((item) => item.name === command.name && item.cwd === command.cwd && item.source === command.source)) commands.push(command);
}

function directoryOf(relativePath: string): string {
  const directory = dirname(relativePath);
  // Commands from a repository-root manifest must use the portable current
  // directory marker. An empty cwd is semantically similar to '.', but it
  // produces invalid planner titles and cannot pass the strict TestPlan text
  // contract after interpolation.
  return directory === '.' ? '.' : normalizeRelative(directory);
}

function normalizeRelative(path: string): string {
  return path.split(sep).join('/');
}

function assertLexicallyInside(rootDir: string, candidate: string): void {
  const path = relative(rootDir, candidate);
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) throw new Error('Repository scan path is outside repository.');
}

function assertReallyInside(rootDir: string, candidate: string): void {
  assertLexicallyInside(rootDir, candidate);
}

function isMissing(error: unknown): boolean {
  return isErrno(error, 'ENOENT');
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code;
}

function compareComponents(left: RepositoryComponent, right: RepositoryComponent): number {
  return compareCodeUnits(left.root, right.root) || compareCodeUnits(left.id, right.id) || compareCodeUnits(left.runtime, right.runtime);
}

function compareCommands(left: DetectedCommand, right: DetectedCommand): number {
  return compareCodeUnits(left.name, right.name) || compareCodeUnits(left.cwd, right.cwd) || compareCodeUnits(left.source, right.source);
}

function compareCandidateDirectories(left: string, right: string): number {
  return left.split('/').length - right.split('/').length || compareCodeUnits(left, right);
}

function deduplicateGaps(gaps: RepositoryScanGap[]): RepositoryScanGap[] {
  const unique = new Map<string, RepositoryScanGap>();
  for (const gap of gaps) unique.set(`${gap.code}\u0000${gap.detail}`, gap);
  return [...unique.values()].sort((left, right) => compareCodeUnits(left.code, right.code) || compareCodeUnits(left.detail, right.detail));
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function detectPythonFramework(dependencies: string[]): string | undefined {
  for (const framework of ['django', 'fastapi', 'flask']) {
    const packageName = new RegExp(`^${framework}(?:$|[\\s<>=!~\\[])`, 'i');
    if (dependencies.some((dependency) => packageName.test(dependency.trim()))) return framework;
  }
  return undefined;
}
