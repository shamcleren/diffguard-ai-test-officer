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

    let stdout: string;
    try {
      stdout = await runCommand(this.config.command, JSON.stringify({
        task: input.task,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
      }), this.config.timeoutMs, input.signal);
    } catch (error) {
      if (input.signal?.aborted) throw new Error(`Local codeagent request aborted for ${input.task}.`);
      throw error;
    }

    return input.schema.parse(JSON.parse(stdout));
  }
}

function runCommand(command: string, stdin: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const [bin, ...args] = command.split(/\s+/).filter(Boolean);
  if (!bin) return Promise.reject(new Error('CODEAGENT_COMMAND is empty.'));
  if (signal?.aborted) return Promise.reject(new Error('Local codeagent aborted.'));

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      child.kill('SIGTERM');
      rejectOnce(new Error('Local codeagent aborted.'));
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      rejectOnce(new Error(`Local codeagent timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      rejectOnce(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString('utf-8').trim());
        return;
      }
      reject(new Error(`Local codeagent exited with ${code}: ${Buffer.concat(stderr).toString('utf-8').slice(0, 500)}`));
    });

    child.stdin.end(stdin);
  });
}
