import { describe, it } from 'mocha';
import { expect } from 'earl';
import type { Task, TaskEvent } from 'manus-api';
import { classifyWaiting, deriveStatus } from './status';

let seq = 0;
function event<T extends TaskEvent['type']>(type: T, payload: Omit<Extract<TaskEvent, { type: T }>, 'id' | 'type' | 'timestamp'> = {} as never): TaskEvent {
  seq++;
  return { id: `e${seq}`, timestamp: String(seq), type, ...payload } as TaskEvent;
}
const user = () => event('user_message', { user_message: { content: 'go' } });
const task = (status: Task['status'], extra: Partial<Task> = {}): Task => ({ id: 't', status, ...extra });
const done = { outcome: 'done' as const, summary: 's', question: null, changed_files: [], open_questions: [] };

describe('bridge/status', () => {
  it('classifies waiting event types', () => {
    expect(classifyWaiting('messageAskUser')).toEqual('question');
    expect(classifyWaiting('cascadeAskUser')).toEqual('question');
    expect(classifyWaiting('needConnectMyBrowser')).toEqual('takeover');
    expect(classifyWaiting('gmailSendAction')).toEqual('confirmation');
    expect(classifyWaiting(undefined)).toEqual('confirmation');
  });

  it('maps running, error and waiting', () => {
    expect(deriveStatus(task('running'), [], undefined, Infinity)).toEqual('running');
    expect(deriveStatus(task('error'), [], undefined, Infinity)).toEqual('failed');
    const asking = [user(), event('status_update', { status_update: { agent_status: 'waiting', status_detail: { waiting_for_event_type: 'messageAskUser' } } })];
    expect(deriveStatus(task('waiting'), asking, undefined, Infinity)).toEqual('needs_input');
    const confirming = [user(), event('status_update', { status_update: { agent_status: 'waiting', status_detail: { waiting_for_event_type: 'gmailSendAction', waiting_for_event_id: 'R0ay' } } })];
    expect(deriveStatus(task('waiting'), confirming, undefined, Infinity)).toEqual('needs_confirmation');
    expect(deriveStatus(task('waiting'), [user(), event('status_update', { status_update: { agent_status: 'running' } })], undefined, Infinity)).toEqual('needs_takeover');
    expect(deriveStatus(task('waiting'), [user()], undefined, 1000)).toEqual('running');
  });

  it('maps stopped by the envelope outcome, the user_stop event and background jobs', () => {
    expect(deriveStatus(task('stopped'), [user()], done, Infinity)).toEqual('completed');
    expect(deriveStatus(task('stopped'), [user()], undefined, Infinity)).toEqual('completed');
    expect(deriveStatus(task('stopped'), [user()], { ...done, outcome: 'needs_input' }, Infinity)).toEqual('needs_input');
    expect(deriveStatus(task('stopped'), [user()], { ...done, outcome: 'blocked' }, Infinity)).toEqual('failed');
    expect(deriveStatus(task('stopped'), [user(), event('user_stop')], done, Infinity)).toEqual('stopped');
    expect(deriveStatus(task('stopped'), [event('user_stop'), user()], done, Infinity)).toEqual('completed');
    expect(deriveStatus(task('stopped', { has_running_background_jobs: true }), [user()], done, Infinity)).toEqual('running');
    expect(deriveStatus(task('stopped'), [user(), event('error_message', { error_message: { content: 'boom' } })], undefined, Infinity)).toEqual('failed');
  });
});
