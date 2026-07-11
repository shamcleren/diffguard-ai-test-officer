import type { AgentEvent } from './agentRuntime.js';
import { assertPositiveSafeInteger } from './boundedStreams.js';

export const MIN_EVENT_COUNT = 2;
export const MIN_EVENT_BYTES = 2_048;

const MAX_COMPACT_CRITICAL_BYTES = 1_536;
const MAX_PERMISSION_ID_BYTES = 128;
const TRUNCATION_MESSAGE = 'CodeBuddy ACP events truncated by configured event budget.';
const TRUNCATION_SUFFIX = '...[truncated]';

type EventPriority = 'low' | 'important' | 'critical';
type CriticalEvent = Extract<AgentEvent, { type: 'permission' | 'error' }>;

interface StoredEvent {
  event: AgentEvent;
  priority: EventPriority;
  serializedBytes: number;
  truncationWarning: boolean;
}

interface PreparedEvent {
  event: AgentEvent;
  priority: EventPriority;
  serializedBytes: number;
  wasCompacted: boolean;
}

export interface AgentEventSink {
  push(event: AgentEvent): void;
}

/**
 * Every accepted budget retains exactly one truncation warning after the first
 * truncation and the most recently received permission or error event.
 */
export class BoundedAgentEvents implements AgentEventSink {
  private readonly stored: StoredEvent[] = [];
  private totalSerializedBytes = 2;
  private truncated = false;

  constructor(
    private readonly maxCount: number,
    private readonly maxBytes: number,
  ) {
    assertEventBudgetFeasible(maxCount, maxBytes);
  }

  push(event: AgentEvent): void {
    const prepared = prepareEvent(event);
    if (this.truncated) {
      this.retainAfterTruncation(prepared);
      return;
    }
    if (!prepared.wasCompacted && this.canAppend(prepared.serializedBytes)) {
      this.append(prepared.event, prepared.priority, prepared.serializedBytes, false);
      return;
    }

    this.truncated = true;
    this.ensureTruncationWarning();
    this.retainAfterTruncation(prepared);
  }

  snapshot(): AgentEvent[] {
    return this.stored.map(({ event }) => event);
  }

  private retainAfterTruncation(prepared: PreparedEvent): void {
    if (prepared.priority !== 'low') {
      this.appendWithEviction(prepared.event, prepared.priority, prepared.serializedBytes);
    }
  }

  private appendWithEviction(event: AgentEvent, priority: EventPriority, serializedBytes: number): void {
    while (!this.canAppend(serializedBytes)) {
      const removable = this.findRemovable(priority);
      if (removable < 0) {
        if (priority === 'critical') throw new Error('Accepted event budget could not retain a critical event.');
        return;
      }
      this.remove(removable);
    }
    this.append(event, priority, serializedBytes, false);
  }

  private ensureTruncationWarning(): void {
    if (this.stored.some(({ truncationWarning }) => truncationWarning)) return;
    const warning: AgentEvent = { type: 'warning', message: TRUNCATION_MESSAGE, at: new Date().toISOString() };
    const warningBytes = serializedEventBytes(warning);
    while (!this.canAppend(warningBytes)) this.remove(this.findWarningRemoval());
    this.append(warning, 'important', warningBytes, true);
  }

  private findWarningRemoval(): number {
    const nonCritical = this.stored.findIndex(({ priority }) => priority !== 'critical');
    if (nonCritical >= 0) return nonCritical;
    let latestCritical = -1;
    for (let index = this.stored.length - 1; index >= 0; index -= 1) {
      if (this.stored[index]?.priority === 'critical') {
        latestCritical = index;
        break;
      }
    }
    const olderCritical = this.stored.findIndex(({ priority }, index) => priority === 'critical' && index !== latestCritical);
    if (olderCritical >= 0) return olderCritical;
    throw new Error('Accepted event budget could not retain its truncation warning.');
  }

  private findRemovable(incoming: EventPriority): number {
    const low = this.stored.findIndex(({ priority }) => priority === 'low');
    if (low >= 0) return low;
    const important = this.stored.findIndex(({ priority, truncationWarning }) => (
      priority === 'important' && !truncationWarning
    ));
    if (important >= 0 || incoming === 'important') return important;
    return this.stored.findIndex(({ priority }) => priority === 'critical');
  }

  private canAppend(eventBytes: number): boolean {
    const separatorBytes = this.stored.length === 0 ? 0 : 1;
    return this.stored.length < this.maxCount
      && this.totalSerializedBytes + separatorBytes + eventBytes <= this.maxBytes;
  }

  private append(
    event: AgentEvent,
    priority: EventPriority,
    serializedBytes: number,
    truncationWarning: boolean,
  ): void {
    this.totalSerializedBytes += serializedBytes + (this.stored.length === 0 ? 0 : 1);
    this.stored.push({ event, priority, serializedBytes, truncationWarning });
  }

  private remove(index: number): void {
    const previousCount = this.stored.length;
    const removed = this.stored.splice(index, 1)[0]!;
    this.totalSerializedBytes -= removed.serializedBytes + (previousCount === 1 ? 0 : 1);
  }
}

export function assertEventBudgetFeasible(maxCount: number, maxBytes: number): void {
  assertPositiveSafeInteger(maxCount, 'CodeBuddy ACP maxEventCount');
  assertPositiveSafeInteger(maxBytes, 'CodeBuddy ACP maxEventBytes');
  if (maxCount < MIN_EVENT_COUNT) throw new Error(`CodeBuddy ACP maxEventCount must be at least ${MIN_EVENT_COUNT}.`);
  if (maxBytes < MIN_EVENT_BYTES) throw new Error(`CodeBuddy ACP maxEventBytes must be at least ${MIN_EVENT_BYTES}.`);
}

function compactCriticalEvent(event: CriticalEvent): { event: CriticalEvent; wasCompacted: boolean } {
  if (serializedEventBytes(event) <= MAX_COMPACT_CRITICAL_BYTES) return { event, wasCompacted: false };
  if (event.type === 'error') {
    const message = truncateForSerializedBudget(event.message, (candidate) => (
      serializedEventBytes({ ...event, message: candidate }) <= MAX_COMPACT_CRITICAL_BYTES
    ));
    return { event: { ...event, message }, wasCompacted: true };
  }

  const id = truncateUtf8(event.id, MAX_PERMISSION_ID_BYTES);
  const action = truncateForSerializedBudget(event.action, (candidate) => (
    serializedEventBytes({ ...event, id, action: candidate }) <= MAX_COMPACT_CRITICAL_BYTES
  ));
  return { event: { ...event, id, action }, wasCompacted: true };
}

function prepareEvent(event: AgentEvent): PreparedEvent {
  const priority = eventPriority(event);
  const compacted = event.type === 'permission' || event.type === 'error'
    ? compactCriticalEvent(event)
    : undefined;
  const prepared = compacted?.event ?? event;
  return {
    event: prepared,
    priority,
    serializedBytes: serializedEventBytes(prepared),
    wasCompacted: compacted?.wasCompacted ?? false,
  };
}

function truncateForSerializedBudget(text: string, fits: (candidate: string) => boolean): string {
  const rawCapped = truncateUtf8(text, MAX_COMPACT_CRITICAL_BYTES);
  if (fits(rawCapped)) return rawCapped;
  const prefix = rawCapped.endsWith(TRUNCATION_SUFFIX)
    ? rawCapped.slice(0, -TRUNCATION_SUFFIX.length)
    : rawCapped;
  const codePoints = Array.from(prefix);
  let lower = 0;
  let upper = codePoints.length;
  while (lower < upper) {
    const length = Math.ceil((lower + upper) / 2);
    if (fits(`${codePoints.slice(0, length).join('')}${TRUNCATION_SUFFIX}`)) lower = length;
    else upper = length - 1;
  }
  return `${codePoints.slice(0, lower).join('')}${TRUNCATION_SUFFIX}`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const prefixBudget = maxBytes - Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8');
  let prefix = '';
  let prefixBytes = 0;
  for (const codePoint of text) {
    const codePointBytes = Buffer.byteLength(codePoint, 'utf8');
    if (prefixBytes + codePointBytes > prefixBudget) break;
    prefix += codePoint;
    prefixBytes += codePointBytes;
  }
  return `${prefix}${TRUNCATION_SUFFIX}`;
}

function serializedEventBytes(event: AgentEvent): number {
  return Buffer.byteLength(JSON.stringify(event), 'utf8');
}

function eventPriority(event: AgentEvent): EventPriority {
  if (event.type === 'error' || event.type === 'permission') return 'critical';
  if (event.type === 'warning') return 'important';
  return 'low';
}
