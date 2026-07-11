import type { AgentEvent } from './agentRuntime.js';
import { assertPositiveSafeInteger } from './boundedStreams.js';

const TRUNCATION_MESSAGE = 'CodeBuddy ACP events truncated by configured event budget.';

type EventPriority = 'low' | 'important' | 'critical';

interface StoredEvent {
  event: AgentEvent;
  priority: EventPriority;
  truncationWarning: boolean;
}

export interface AgentEventSink {
  push(event: AgentEvent): void;
}

export class BoundedAgentEvents implements AgentEventSink {
  private readonly stored: StoredEvent[] = [];
  private truncated = false;

  constructor(
    private readonly maxCount: number,
    private readonly maxBytes: number,
  ) {
    assertPositiveSafeInteger(maxCount, 'CodeBuddy ACP maxEventCount');
    assertPositiveSafeInteger(maxBytes, 'CodeBuddy ACP maxEventBytes');
  }

  push(event: AgentEvent): void {
    const priority = eventPriority(event);
    if (this.truncated && priority === 'low') return;
    if (this.canAppend(event)) {
      this.append(event, priority, false);
      return;
    }

    this.truncated = true;
    if (priority !== 'low') this.appendWithEviction(event, priority);
    this.ensureTruncationWarning();
  }

  snapshot(): AgentEvent[] {
    return this.stored.map(({ event }) => event);
  }

  private appendWithEviction(event: AgentEvent, priority: EventPriority): void {
    while (!this.canAppend(event)) {
      const removable = this.findRemovable(priority);
      if (removable < 0) return;
      this.stored.splice(removable, 1);
    }
    this.append(event, priority, false);
  }

  private ensureTruncationWarning(): void {
    if (this.stored.some(({ truncationWarning }) => truncationWarning)) return;
    const warning: AgentEvent = { type: 'warning', message: TRUNCATION_MESSAGE, at: new Date().toISOString() };
    while (!this.canAppend(warning)) {
      let removable = this.stored.findIndex(({ priority, truncationWarning }) => (
        priority !== 'critical' && !truncationWarning
      ));
      if (removable < 0) removable = this.stored.findIndex((entry, index) => (
        entry.priority === 'critical' && index < this.stored.length - 1
      ));
      if (removable < 0) return;
      this.stored.splice(removable, 1);
    }
    this.append(warning, 'important', true);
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

  private canAppend(event: AgentEvent): boolean {
    if (this.stored.length >= this.maxCount) return false;
    const events = [...this.stored.map((entry) => entry.event), event];
    return Buffer.byteLength(JSON.stringify(events), 'utf8') <= this.maxBytes;
  }

  private append(event: AgentEvent, priority: EventPriority, truncationWarning: boolean): void {
    this.stored.push({ event, priority, truncationWarning });
  }
}

function eventPriority(event: AgentEvent): EventPriority {
  if (event.type === 'error' || event.type === 'permission') return 'critical';
  if (event.type === 'warning') return 'important';
  return 'low';
}
