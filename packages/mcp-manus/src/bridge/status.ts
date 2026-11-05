import { lastEventOfType, pendingWaiting, wasStoppedByUser } from 'manus-api';
import type { Task, TaskEvent } from 'manus-api';
import type { Envelope } from './envelope';
import { STALE_TERMINAL_GRACE_MS } from './poll';
import type { BridgeStatus, PendingKind } from './result';

/** Agent questions use `task.sendMessage`; these waiting types need the Manus UI or an external flow (task-lifecycle docs). */
const QUESTION_EVENT_TYPES = new Set(['messageAskUser', 'cascadeAskUser']);
const TAKEOVER_EVENT_TYPES = new Set(['needConnectMyBrowser', 'connectorOauthExpired', 'selfConfigSaveAction']);

export function classifyWaiting(eventType: string | undefined): PendingKind {
  if (eventType !== undefined && QUESTION_EVENT_TYPES.has(eventType)) return 'question';
  if (eventType !== undefined && TAKEOVER_EVENT_TYPES.has(eventType)) return 'takeover';
  return 'confirmation';
}

const WAITING_STATUS: Record<PendingKind, BridgeStatus> = {
  question: 'needs_input',
  confirmation: 'needs_confirmation',
  takeover: 'needs_takeover'
};

/** Whether an `error_message` event arrived after the newest user message. */
function failedInCurrentTurn(events: readonly TaskEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const type = events[i].type;
    if (type === 'error_message') return true;
    if (type === 'user_message') return false;
  }
  return false;
}

/** The events after the newest user message, so a follow-up turn never reports an earlier turn's answer, question or files. */
export function currentTurnEvents(events: readonly TaskEvent[]): readonly TaskEvent[] {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'user_message') return events.slice(i + 1);
  }
  return events;
}

/**
 * Maps the API state to the result status (design D9, D11; P0 G1 to G4). `events` must be in
 * ascending order. `turnElapsedMs` is the time since the turn's API call returned: `task.detail`
 * shows `waiting` for a moment right after `task.create`, so an unexplained waiting counts as
 * running until the stale grace has passed, as in the poll loop.
 */
export function deriveStatus(task: Task, events: readonly TaskEvent[], envelope: Envelope | undefined, turnElapsedMs: number): BridgeStatus {
  switch (task.status) {
    case 'running':
      return 'running';
    case 'error':
      return 'failed';
    case 'waiting': {
      // Without a waiting `status_update` the bridge cannot tell what Manus waits for; only the user can look.
      const waiting = pendingWaiting(events);
      if (waiting) return WAITING_STATUS[classifyWaiting(waiting.waiting_for_event_type)];
      return turnElapsedMs < STALE_TERMINAL_GRACE_MS ? 'running' : 'needs_takeover';
    }
    case 'stopped': {
      if (task.has_running_background_jobs === true) return 'running';
      if (wasStoppedByUser(events)) return 'stopped';
      if (envelope?.outcome === 'needs_input') return 'needs_input';
      if (envelope?.outcome === 'blocked' || failedInCurrentTurn(events)) return 'failed';
      return 'completed';
    }
    default:
      return 'running';
  }
}

export function latestErrorText(events: readonly TaskEvent[]): string | undefined {
  return lastEventOfType(events, 'error_message')?.error_message.content;
}
