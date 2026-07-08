export function extractValidationCommands(body: string | undefined): string[] {
  if (!body) return [];

  const lines = body.split(/\r?\n/);
  const commands: string[] = [];
  let inValidationSection = false;
  let inFence = false;

  for (const line of lines) {
    const heading = line.match(/^#{1,6}\s*(.+?)\s*$/);
    if (heading) {
      if (inValidationSection) break;
      inValidationSection = isValidationHeading(heading[1] ?? '');
      continue;
    }

    if (!inValidationSection) continue;

    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }

    const command = normalizeValidationCommand(line);
    if (!command) continue;
    if (inFence || looksLikeValidationCommand(command)) commands.push(command);
  }

  return Array.from(new Set(commands));
}

function isValidationHeading(value: string): boolean {
  return /(验证|测试|verification|validate|validation|test)/i.test(value);
}

function normalizeValidationCommand(line: string): string | undefined {
  const command = line
    .trim()
    .replace(/^[-*]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^`(.+)`$/, '$1')
    .trim();

  if (!command || command.startsWith('#')) return undefined;
  if (/^```/.test(command)) return undefined;
  if (/^[\u4e00-\u9fff]/.test(command)) return undefined;
  return command;
}

function looksLikeValidationCommand(command: string): boolean {
  return /^(cd|git diff --check|go test|GOOS=|CGO_ENABLED=|npm |pnpm |yarn |pytest|python -m pytest|make test|uv run)/.test(command);
}
