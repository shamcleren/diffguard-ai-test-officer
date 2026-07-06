import { spawn } from 'node:child_process';
import type { z } from 'zod';
import type { GenerateJsonInput, JsonLlmClient, LlmConfig } from '../llm/types.js';

export class LocalCodeAgentJsonClient implements JsonLlmClient {
  readonly enabled: boolean;
  readonly required: boolean;

  constructor(private readonly config: LlmConfig) {
    this.enabled = config.enabled;
    this.required = config.required;
  }

  async generateJson<TSchema extends z.ZodTypeAny>(input: GenerateJsonInput<TSchema>): Promise<z.infer<TSchema> | undefined> {
    if (!this.config.enabled) return undefined;
    if (!this.config.command) throw new Error('CODEAGENT_COMMAND is required when LLM_PROVIDER=codeagent.');

    const stdout = await runCommand(this.config.command, JSON.stringify({
      task: input.task,
      systemPrompt: input.systemPrompt,
      userPrompt: input.userPrompt,
    }), this.config.timeoutMs);

    return input.schema.parse(JSON.parse(stdout));
  }
}

function runCommand(command: string, stdin: string, timeoutMs: number): Promise<string> {
  const [bin, ...args] = command.split(/\s+/).filter(Boolean);
  if (!bin) return Promise.reject(new Error('CODEAGENT_COMMAND is empty.'));

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Local codeagent timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString('utf-8').trim());
        return;
      }
      reject(new Error(`Local codeagent exited with ${code}: ${Buffer.concat(stderr).toString('utf-8').slice(0, 500)}`));
    });

    child.stdin.end(stdin);
  });
}
