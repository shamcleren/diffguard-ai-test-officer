import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { readBoundedRegularFile } from '../fs/safeFileReader.js';
import { FULL_GIT_OID, type WorkspaceHandle } from '../workspace/workspaceManager.js';

export const CHECKOUT_EVIDENCE_LIMITS = Object.freeze({
  files: 12,
  pathCharacters: 4_096,
  pathSegmentCharacters: 255,
  fileBytes: 16 * 1024,
  totalBytes: 64 * 1024,
});

const trustedCheckoutEvidenceBrand: unique symbol = Symbol('diffguard.trusted-checkout-evidence');
const issuedEvidence = new WeakSet<object>();

export interface TrustedCheckoutEvidence {
  readonly revision: string;
  readonly relevantFileClips: readonly Readonly<{ path: string; content: string }>[];
  readonly [trustedCheckoutEvidenceBrand]: true;
}

export type CheckoutEvidenceWorkspace = Pick<WorkspaceHandle, 'headDir' | 'revisions'>;

export class CheckoutEvidenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CheckoutEvidenceError';
  }
}

/**
 * Produces revision-bound evidence from the exact prepared head checkout. Callers
 * provide paths, never contents or a claimed revision. The returned value is
 * branded and registered inside this module so copied plain objects are not trusted.
 */
export async function collectCheckoutEvidenceFromWorkspace(
  workspace: CheckoutEvidenceWorkspace,
  expectedHeadSha: string | undefined,
  evidencePaths: readonly string[],
): Promise<TrustedCheckoutEvidence> {
  if (!workspace || typeof workspace !== 'object' || typeof workspace.headDir !== 'string'
    || !workspace.revisions || typeof workspace.revisions !== 'object') {
    throw new CheckoutEvidenceError('Trusted checkout workspace is unavailable.');
  }
  const actualHead = workspace.revisions.head;
  if (!expectedHeadSha || !actualHead || !FULL_GIT_OID.test(expectedHeadSha) || !FULL_GIT_OID.test(actualHead)
    || actualHead !== expectedHeadSha) {
    throw new CheckoutEvidenceError('Trusted checkout revision does not match the collected change context.');
  }
  if (!Array.isArray(evidencePaths) || evidencePaths.length === 0
    || evidencePaths.length > CHECKOUT_EVIDENCE_LIMITS.files) {
    throw new CheckoutEvidenceError('Trusted checkout evidence path count is invalid.');
  }

  const paths = [...evidencePaths];
  for (const path of paths) assertPortableEvidencePath(path);
  paths.sort(compareCodeUnits);
  if (paths.some((path, index) => index > 0 && path === paths[index - 1])) {
    throw new CheckoutEvidenceError('Trusted checkout evidence paths must be unique.');
  }

  let approvedRoot: string;
  try {
    approvedRoot = await realpath(workspace.headDir);
  } catch (error) {
    throw new CheckoutEvidenceError('Trusted checkout head directory is unavailable.', { cause: error });
  }

  let totalBytes = 0;
  const clips: Array<Readonly<{ path: string; content: string }>> = [];
  for (const path of paths) {
    try {
      const read = await readBoundedRegularFile({
        path: resolve(approvedRoot, path),
        approvedRoot,
        maxBytes: CHECKOUT_EVIDENCE_LIMITS.fileBytes,
      });
      totalBytes += read.bytesRead;
      if (totalBytes > CHECKOUT_EVIDENCE_LIMITS.totalBytes) {
        throw new CheckoutEvidenceError('Trusted checkout evidence exceeds the aggregate byte limit.');
      }
      clips.push(Object.freeze({ path, content: read.text }));
    } catch (error) {
      if (error instanceof CheckoutEvidenceError) throw error;
      throw new CheckoutEvidenceError('Trusted checkout evidence could not be read safely.', { cause: error });
    }
  }

  const evidence = Object.freeze({
    revision: actualHead,
    relevantFileClips: Object.freeze(clips),
    [trustedCheckoutEvidenceBrand]: true as const,
  });
  issuedEvidence.add(evidence);
  return evidence;
}

export function isTrustedCheckoutEvidence(value: unknown): value is TrustedCheckoutEvidence {
  return Boolean(value && typeof value === 'object' && issuedEvidence.has(value as object)
    && (value as Partial<TrustedCheckoutEvidence>)[trustedCheckoutEvidenceBrand] === true);
}

function assertPortableEvidencePath(path: unknown): asserts path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > CHECKOUT_EVIDENCE_LIMITS.pathCharacters
    || isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path) || !/^[A-Za-z0-9._/-]+$/.test(path)) {
    throw new CheckoutEvidenceError('Trusted checkout evidence path is not portable.');
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'
    || segment.length > CHECKOUT_EVIDENCE_LIMITS.pathSegmentCharacters)) {
    throw new CheckoutEvidenceError('Trusted checkout evidence path contains an invalid segment.');
  }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
