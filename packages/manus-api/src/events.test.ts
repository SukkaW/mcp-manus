import { describe, it } from 'mocha';
import { expect } from 'earl';
import {
  finalAssistantMessage, latestAgentStatus, outputAttachments, pendingWaiting, structuredOutput, toMillis, wasStoppedByUser
} from './events';
import type { TaskEvent } from './types';

let seq = 0;
function event<T extends TaskEvent['type']>(type: T, payload: Omit<Extract<TaskEvent, { type: T }>, 'id' | 'type' | 'timestamp'> = {} as never): TaskEvent {
  seq++;
  return { id: `e${seq}`, timestamp: String(1_793_260_000_000 + seq), type, ...payload } as TaskEvent;
}

const user = (content: string) => event('user_message', { user_message: { content } });
const assistant = (content: string, delivery_kind?: string, attachments?: Array<{ filename: string }>) => event('assistant_message', { assistant_message: { content, delivery_kind, attachments } });
const status = (agent_status: 'running' | 'stopped' | 'waiting' | 'error', status_detail?: Record<string, unknown>) => event('status_update', { status_update: { agent_status, status_detail } });

describe('events', () => {
  it('parses millisecond timestamps serialized as strings', () => {
    expect(toMillis('1793260053052')).toEqual(1_793_260_053_052);
    expect(toMillis(12)).toEqual(12);
    expect(toMillis(undefined)).toEqual(undefined);
    expect(toMillis('abc')).toEqual(undefined);
  });

  it('picks the last result message as the final answer, not the last assistant message', () => {
    const events = [user('go'), assistant('starting', 'opening'), assistant('done: 42', 'result'), assistant('by the way', 'progress')];
    expect(finalAssistantMessage(events)?.assistant_message.content).toEqual('done: 42');
  });

  it('falls back to the last assistant message when no delivery_kind is present', () => {
    const events = [user('go'), assistant('first'), assistant('second')];
    expect(finalAssistantMessage(events)?.assistant_message.content).toEqual('second');
    expect(finalAssistantMessage([user('go')])).toEqual(undefined);
  });

  it('returns the attachments of the final answer', () => {
    const events = [assistant('draft', 'progress', [{ filename: 'draft.md' }]), assistant('final', 'result', [{ filename: 'report.md' }])];
    expect(outputAttachments(events)).toEqual([{ filename: 'report.md' }]);
    expect(outputAttachments([])).toEqual([]);
  });

  it('returns the latest structured output', () => {
    const events = [
      event('structured_output_result', { structured_output_result: { success: true, value: { product: 391 } } }),
      user('again'),
      event('structured_output_result', { structured_output_result: { success: true, value: { doubled: 782 } } })
    ];
    expect(structuredOutput(events)).toEqual({ success: true, value: { doubled: 782 } });
    expect(structuredOutput([user('x')])).toEqual(undefined);
  });

  it('detects a stop by the user only when no later user message exists', () => {
    expect(wasStoppedByUser([user('go'), status('running'), event('user_stop'), status('stopped')])).toEqual(true);
    expect(wasStoppedByUser([user('go'), event('user_stop'), user('continue'), status('stopped')])).toEqual(false);
    expect(wasStoppedByUser([user('go'), status('stopped')])).toEqual(false);
  });

  it('reports the latest agent status', () => {
    expect(latestAgentStatus([status('running'), status('stopped')])).toEqual('stopped');
    expect(latestAgentStatus([user('go')])).toEqual(undefined);
  });

  it('exposes the waiting detail only while the task is waiting', () => {
    const detail = { waiting_for_event_id: 'R0ay', waiting_for_event_type: 'gmailSendAction' };
    expect(pendingWaiting([status('running'), status('waiting', detail)])).toEqual(detail);
    expect(pendingWaiting([status('waiting', detail), status('running')])).toEqual(undefined);
    expect(pendingWaiting([status('waiting')])).toEqual({});
  });
});
