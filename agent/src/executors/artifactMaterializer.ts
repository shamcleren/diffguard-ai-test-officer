import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep, win32 } from 'node:path';
import {
  GENERATED_ARTIFACTS_SCHEMA,
  type GeneratedArtifact,
} from '../planners/testPlan.js';
import type { WorkspaceHandle, WorkspaceRevision } from '../workspace/workspaceManager.js';

export interface MaterializedArtifact {
  relativePath: string;
  sha256: string;
  size: number;
  purpose: GeneratedArtifact['purpose'];
}

export type ArtifactWorkspace = Pick<
  WorkspaceHandle,
  'generatedDir' | 'baseGeneratedDir' | 'preflightGenerated' | 'writeGenerated' | 'removeGenerated'
>;

export async function materializeArtifacts(
  input: unknown,
  workspace: ArtifactWorkspace,
  revision: WorkspaceRevision = 'head',
): Promise<MaterializedArtifact[]> {
  const artifacts = parseArtifacts(input).map((artifact) => ({
    ...artifact,
    relativePath: normalizePath(artifact.relativePath),
  }));
  artifacts.sort((left, right) => compareCodeUnits(left.relativePath, right.relativePath));
  assertUniquePaths(artifacts);
  assertPortablePathUniqueness(artifacts);
  const approvedGeneratedDir = revision === 'base' ? workspace.baseGeneratedDir : workspace.generatedDir;
  if (!approvedGeneratedDir) throw new Error('Base generated directory is unavailable.');

  // Preflight every destination before the first mutation. WorkspaceHandle owns
  // the realpath/symlink boundary; callers cannot substitute arbitrary repo paths.
  for (const artifact of artifacts) {
    const target = await workspace.preflightGenerated(artifact.relativePath, revision);
    assertResolvedInside(approvedGeneratedDir, target);
  }

  const records: MaterializedArtifact[] = [];
  const written: string[] = [];
  const attempted: string[] = [];
  try {
    for (const artifact of artifacts) {
      attempted.push(artifact.relativePath);
      await workspace.writeGenerated(artifact.relativePath, artifact.content, revision);
      written.push(artifact.relativePath);
      records.push({
        relativePath: artifact.relativePath,
        sha256: createHash('sha256').update(artifact.content, 'utf8').digest('hex'),
        size: Buffer.byteLength(artifact.content, 'utf8'),
        purpose: artifact.purpose,
      });
    }
  } catch {
    const rollbackErrors: Error[] = [];
    const rollbackPaths = [...new Set([...written, ...attempted])].reverse();
    for (const relativePath of rollbackPaths) {
      try {
        await workspace.removeGenerated(relativePath, revision);
      } catch {
        rollbackErrors.push(new Error('Generated artifact rollback failed.'));
      }
    }
    const writeError = new Error('Unable to materialize an artifact in the generated workspace.');
    if (rollbackErrors.length > 0) {
      throw new AggregateError([writeError, ...rollbackErrors], 'Artifact materialization and rollback failed.');
    }
    throw writeError;
  }
  return records;
}

function assertPortablePathUniqueness(artifacts: readonly GeneratedArtifact[]): void {
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    const collisionKey = artifact.relativePath.normalize('NFC').toLowerCase();
    if (seen.has(collisionKey)) throw new Error('Generated artifact path collision after NFC case-fold normalization.');
    seen.add(collisionKey);
  }
}

function parseArtifacts(input: unknown): GeneratedArtifact[] {
  let result: ReturnType<typeof GENERATED_ARTIFACTS_SCHEMA.safeParse>;
  try {
    result = GENERATED_ARTIFACTS_SCHEMA.safeParse(input);
  } catch (error) {
    if (error instanceof Error && /^TestPlan /.test(error.message)) {
      throw new Error(`Invalid generated artifacts: ${error.message}`);
    }
    throw new Error('Invalid generated artifacts: unsafe input.');
  }
  if (!result.success) {
    const kinds = result.error.issues.map((issue) => issue.code === 'custom' ? issue.message : issue.code);
    throw new Error(`Invalid generated artifacts: ${kinds.join('; ')}.`);
  }
  return result.data;
}

function assertUniquePaths(artifacts: readonly GeneratedArtifact[]): void {
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    if (seen.has(artifact.relativePath)) throw new Error('Duplicate generated artifact path.');
    seen.add(artifact.relativePath);
  }
}

function normalizePath(value: string): string {
  if (!value || /[\u0000\r\n]/.test(value) || isAbsolute(value) || win32.isAbsolute(value)) {
    throw new Error('Generated artifact path is outside generated directory.');
  }
  const normalized = value.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (segments.includes('..') || segments.includes('') || normalized === '.' || normalized.endsWith('/')) {
    throw new Error('Generated artifact path is outside generated directory.');
  }
  if (segments.includes('.diffguard-owner')) throw new Error('Generated artifact path is reserved.');
  return segments.filter((segment) => segment !== '.').join('/');
}

function assertResolvedInside(generatedDir: string, target: string): void {
  const child = relative(generatedDir, target);
  if (child === '' || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error('Generated artifact path is outside generated directory.');
  }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
