import { describe, it } from 'mocha';
import { expect } from 'earl';
import { formatAgentProfile, parseAgentProfile } from './agent-profile';

describe('formatAgentProfile', () => {
  it('returns lite and standard as is', () => {
    expect(formatAgentProfile('lite')).toEqual('lite');
    expect(formatAgentProfile('standard')).toEqual('standard');
  });

  it('returns max without effort', () => {
    expect(formatAgentProfile('max')).toEqual('max');
  });

  it('appends effort to max', () => {
    expect(formatAgentProfile('max', 'medium')).toEqual('max-medium');
    expect(formatAgentProfile('max', 'ultra')).toEqual('max-ultra');
  });

  it('rejects effort on profiles other than max', () => {
    expect(() => formatAgentProfile('lite', 'high')).toThrow(TypeError, 'only applies to the "max" profile');
    expect(() => formatAgentProfile('standard', 'extra')).toThrow(TypeError);
  });
});

describe('parseAgentProfile', () => {
  it('strips the legacy version prefix reported by the API', () => {
    expect(parseAgentProfile('manus-1.6')).toEqual({ agent_profile: 'standard' });
    expect(parseAgentProfile('manus-1.6-lite')).toEqual({ agent_profile: 'lite' });
    expect(parseAgentProfile('manus-1.6-max')).toEqual({ agent_profile: 'max' });
    expect(parseAgentProfile('manus-1.6-max-high')).toEqual({ agent_profile: 'max', effort: 'high' });
    expect(parseAgentProfile('2.0-max-ultra')).toEqual({ agent_profile: 'max', effort: 'ultra' });
  });

  it('accepts the stable values and the empty string', () => {
    expect(parseAgentProfile('standard')).toEqual({ agent_profile: 'standard' });
    expect(parseAgentProfile('lite')).toEqual({ agent_profile: 'lite' });
    expect(parseAgentProfile('max-medium')).toEqual({ agent_profile: 'max', effort: 'medium' });
    expect(parseAgentProfile('')).toEqual({ agent_profile: 'standard' });
  });

  it('returns undefined for unknown values', () => {
    expect(parseAgentProfile('manus-1.6-max-bogus')).toEqual(undefined);
    expect(parseAgentProfile('turbo')).toEqual(undefined);
    expect(parseAgentProfile(undefined)).toEqual(undefined);
    expect(parseAgentProfile(null)).toEqual(undefined);
  });
});
