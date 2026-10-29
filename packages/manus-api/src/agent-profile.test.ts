import { describe, it } from 'mocha';
import { expect } from 'earl';
import { formatAgentProfile } from './agent-profile';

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
