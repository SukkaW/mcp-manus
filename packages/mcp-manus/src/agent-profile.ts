import { formatAgentProfile } from 'manus-api';
import type { AgentEffort, AgentProfile, AgentProfileValue } from 'manus-api';

export interface AgentProfileInput {
  agent_profile?: AgentProfile,
  effort?: AgentEffort
}

export interface AgentProfileDefaults {
  agent_profile: AgentProfile,
  /** Used only when the resolved profile is `max`. */
  effort?: AgentEffort
}

/**
 * Resolve the per-call profile and effort against the configured defaults (design D7).
 *
 * - `effort` without `agent_profile` implies `max`.
 * - The default effort only applies when the resolved profile is `max`.
 * - `effort` combined with `lite` or `standard` is rejected.
 */
export function resolveAgentProfile(input: AgentProfileInput, defaults: AgentProfileDefaults): AgentProfileValue {
  const profile = input.agent_profile ?? (input.effort == null ? defaults.agent_profile : 'max');
  const effort = input.effort ?? (profile === 'max' ? defaults.effort : undefined);

  return formatAgentProfile(profile, effort);
}
