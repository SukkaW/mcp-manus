export const AGENT_PROFILES = ['lite', 'standard', 'max'] as const;
export type AgentProfile = typeof AGENT_PROFILES[number];

/** Thinking effort. Only applies to the `max` profile. */
export const AGENT_EFFORTS = ['medium', 'high', 'extra', 'ultra'] as const;
export type AgentEffort = typeof AGENT_EFFORTS[number];

/** The `agent_profile` value accepted by the Manus API, e.g. `standard` or `max-high`. */
export type AgentProfileValue = Exclude<AgentProfile, 'max'> | 'max' | `max-${AgentEffort}`;

/**
 * Build the `agent_profile` value that the Manus API accepts.
 *
 * @throws {TypeError} when `effort` is combined with a profile other than `max`.
 */
export function formatAgentProfile(profile: AgentProfile, effort?: AgentEffort): AgentProfileValue {
  if (profile !== 'max') {
    if (effort != null) {
      throw new TypeError(`effort "${effort}" only applies to the "max" profile, got "${profile}"`);
    }
    return profile;
  }

  return effort == null ? 'max' : `max-${effort}`;
}
