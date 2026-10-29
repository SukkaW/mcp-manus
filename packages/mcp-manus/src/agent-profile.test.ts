import { describe, it } from 'mocha';
import { expect } from 'earl';
import { resolveAgentProfile } from './agent-profile';

describe('resolveAgentProfile', () => {
  it('falls back to the default profile', () => {
    expect(resolveAgentProfile({}, { agent_profile: 'standard' })).toEqual('standard');
  });

  it('applies the default effort only to max', () => {
    expect(resolveAgentProfile({}, { agent_profile: 'max', effort: 'high' })).toEqual('max-high');
    expect(resolveAgentProfile({ agent_profile: 'lite' }, { agent_profile: 'max', effort: 'high' })).toEqual('lite');
  });

  it('treats effort without a profile as max', () => {
    expect(resolveAgentProfile({ effort: 'ultra' }, { agent_profile: 'standard' })).toEqual('max-ultra');
  });

  it('prefers the per-call effort over the default effort', () => {
    expect(resolveAgentProfile({ agent_profile: 'max', effort: 'medium' }, { agent_profile: 'standard', effort: 'extra' })).toEqual('max-medium');
  });

  it('rejects effort on lite and standard', () => {
    expect(() => resolveAgentProfile({ agent_profile: 'standard', effort: 'high' }, { agent_profile: 'standard' })).toThrow(TypeError);
  });
});
