import type { ActionResult, ActionEvidence } from '../executors/actionResult.js';

export interface JUnitOptions {
  suiteName?: string;
  evidenceBasePath?: string;
}

/**
 * Serialize action results as a small, interoperable JUnit document. The
 * reporter deliberately treats all values as untrusted diagnostic text: XML
 * escaping and credential redaction happen before any value is interpolated.
 */
export function generateJUnit(results: readonly ActionResult[], options: JUnitOptions = {}): string {
  const suiteName = xmlEscape(redactText(options.suiteName ?? 'DiffGuard AI Test Officer'));
  const tests = results.length;
  const failures = results.filter((result) => result.status === 'failed').length;
  const skipped = results.filter((result) => result.status === 'skipped' || result.status === 'not_run').length;
  const body = results.map((result) => renderTestcase(result, options.evidenceBasePath)).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${suiteName}" tests="${tests}" failures="${failures}" skipped="${skipped}">\n${body}\n</testsuite>\n`;
}

function renderTestcase(result: ActionResult, evidenceBasePath: string | undefined): string {
  const id = xmlEscape(redactText(result.id));
  const title = xmlEscape(redactText(result.title));
  const attributes = `classname="${id}" name="${title}"`;
  const evidence = renderEvidence(result.evidence, evidenceBasePath);
  if (result.status === 'failed') {
    const category = xmlEscape(redactText(result.category ?? 'unknown'));
    const reason = xmlEscape(redactText(result.reason ?? 'Action failed.'));
    return `  <testcase ${attributes}><failure type="${category}" message="${reason}">${reason}</failure>${evidence}</testcase>`;
  }
  if (result.status === 'skipped' || result.status === 'not_run') {
    const reason = xmlEscape(redactText(result.reason ?? 'Action was not run.'));
    return `  <testcase ${attributes}><skipped message="${reason}"/>${evidence}</testcase>`;
  }
  return `  <testcase ${attributes}>${evidence}</testcase>`;
}

function renderEvidence(evidence: ActionEvidence, basePath: string | undefined): string {
  const links = evidence.files?.slice(0, 128).map((file) => {
    const path = safeEvidencePath(file.path, basePath);
    return `${file.kind}: ${path}`;
  }) ?? [];
  const requestCount = (evidence.requests?.length ?? 0) + (evidence.http?.length ?? 0);
  if (requestCount > 0) {
    links.push(`network requests: ${requestCount}`);
    if (evidence.http?.some((entry) => entry.requestHeaders || entry.responseHeaders || entry.request || entry.response)) {
      links.push('http evidence: [REDACTED]');
    }
  }
  const consoleCount = evidence.console?.length ?? 0;
  if (consoleCount > 0) links.push(`console entries: ${consoleCount}`);
  if (links.length === 0) return '';
  const text = xmlEscape(redactText(links.join('\n')));
  return `<system-out>${text}</system-out>`;
}

function safeEvidencePath(value: string, basePath: string | undefined): string {
  const normalized = value.replaceAll('\\', '/');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || normalized.split('/').includes('..')) {
    return '[REDACTED_PATH]';
  }
  const prefix = basePath?.replaceAll('\\', '/').replace(/\/$/, '');
  return `${prefix ? `${prefix}/` : ''}${normalized}`.slice(0, 4_096);
}

function redactText(value: unknown): string {
  let text = typeof value === 'string' ? value : String(value);
  text = text.replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, '$1[REDACTED]');
  text = text.replace(/(cookie\s*[:=]\s*)[^\n]+/gi, '$1[REDACTED]');
  text = text.replace(/((?:api[-_]?key|token|secret|password|credential)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');
  return text.length <= 32_768 ? text : `${text.slice(0, 32_756)}…[truncated]`;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
