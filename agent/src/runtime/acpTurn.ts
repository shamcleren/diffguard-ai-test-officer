import type * as acp from '@agentclientprotocol/sdk';
import type { z } from 'zod';
import type { StructuredTurnInput } from './agentRuntime.js';
import type { AgentEventSink } from './boundedEvents.js';
import { BoundedTextAccumulator } from './boundedStreams.js';

export function composeStructuredPrompt(input: StructuredTurnInput<z.ZodTypeAny>): string {
  return [
    input.systemPrompt,
    `Task: ${input.task}`,
    input.userPrompt,
    'Respond with exactly one JSON document matching the requested schema. Do not include commentary or Markdown.',
  ].join('\n\n');
}

export function recordSessionUpdate(
  update: acp.SessionUpdate,
  events: AgentEventSink,
  output: BoundedTextAccumulator,
): void {
  const at = new Date().toISOString();
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      if (update.content.type === 'text') {
        output.append(update.content.text);
        events.push({ type: 'message', text: update.content.text, at });
      }
      break;
    case 'agent_thought_chunk':
      if (update.content.type === 'text') events.push({ type: 'thought', text: update.content.text, at });
      break;
    case 'tool_call':
      events.push({
        type: 'tool-call',
        id: update.toolCallId,
        title: update.title,
        status: update.status ?? 'pending',
        at,
      });
      break;
    case 'tool_call_update':
      events.push({
        type: 'tool-call',
        id: update.toolCallId,
        title: update.title ?? `Tool call ${update.toolCallId}`,
        status: update.status ?? 'updated',
        at,
      });
      break;
    case 'plan':
      events.push({ type: 'thought', text: describeEntries(update.entries), at });
      break;
    case 'plan_update':
      events.push({ type: 'thought', text: describePlanUpdate(update), at });
      break;
    case 'usage_update':
      events.push({
        type: 'usage',
        contextTokens: update.used,
        contextWindowTokens: update.size,
        at,
      });
      break;
    default:
      break;
  }
}

export function parseStructuredOutput<T extends z.ZodTypeAny>(
  rawText: string,
  input: StructuredTurnInput<T>,
): z.infer<T> {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced?.[1] ?? trimmed);
  } catch (error) {
    throw new Error(`CodeBuddy ACP returned invalid JSON for task "${input.task}": ${errorMessage(error)}`, {
      cause: error,
    });
  }
  try {
    return input.schema.parse(parsed);
  } catch (error) {
    throw new Error(`CodeBuddy ACP response failed schema validation for task "${input.task}": ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

function describePlanUpdate(update: Extract<acp.SessionUpdate, { sessionUpdate: 'plan_update' }>): string {
  const plan = update.plan;
  if (plan.type === 'items') return describeEntries(plan.entries);
  if (plan.type === 'markdown') return plan.content;
  return `Plan updated: ${plan.uri}`;
}

function describeEntries(entries: Array<{ status: string; content: string }>): string {
  return entries.map((entry) => `${entry.status}: ${entry.content}`).join('\n');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
