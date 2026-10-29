import type { Int64String, StatusDetail, TaskAttachment, TaskEvent, TaskEventType, TaskStatus } from './types';

type EventOf<T extends TaskEventType> = Extract<TaskEvent, { type: T }>;

/** Event `timestamp` and plan `started_at` are Unix milliseconds, serialized as decimal strings. */
export function toMillis(value: Int64String | null | undefined): number | undefined {
  if (value == null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** All helpers below expect `events` in ascending order (`task.listMessages` with `order=asc`). */
export function lastEventOfType<T extends TaskEventType>(events: readonly TaskEvent[], type: T): EventOf<T> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === type) return events[i] as EventOf<T>;
  }
  return undefined;
}

/**
 * The agent's final answer: the last `assistant_message` with `delivery_kind: "result"` (P0 F3).
 * Falls back to the last assistant message when no event carries `delivery_kind`.
 */
export function finalAssistantMessage(events: readonly TaskEvent[]): EventOf<'assistant_message'> | undefined {
  let fallback: EventOf<'assistant_message'> | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== 'assistant_message') continue;
    if (event.assistant_message.delivery_kind === 'result') return event;
    fallback ??= event;
  }
  return fallback;
}

export function outputAttachments(events: readonly TaskEvent[]): TaskAttachment[] {
  return finalAssistantMessage(events)?.assistant_message.attachments ?? [];
}

export function structuredOutput(events: readonly TaskEvent[]) {
  return lastEventOfType(events, 'structured_output_result')?.structured_output_result;
}

export function latestAgentStatus(events: readonly TaskEvent[]): TaskStatus | undefined {
  return lastEventOfType(events, 'status_update')?.status_update.agent_status;
}

/**
 * `task.stop` leaves the task `stopped` plus a `user_stop` event (P0 T12). The stop is only
 * current when no user message came after it: a follow-up turn starts the task again.
 */
export function wasStoppedByUser(events: readonly TaskEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const type = events[i].type;
    if (type === 'user_stop') return true;
    if (type === 'user_message') return false;
  }
  return false;
}

/**
 * Details of a pending `waiting` state, from the most recent `status_update`. Not observed in P0
 * (questions arrived as a normal final answer), kept for the documented confirmation flow.
 */
export function pendingWaiting(events: readonly TaskEvent[]): StatusDetail | undefined {
  const status = lastEventOfType(events, 'status_update')?.status_update;
  return status?.agent_status === 'waiting' ? status.status_detail ?? {} : undefined;
}
