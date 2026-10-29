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

export interface ParsedAgentProfile {
  agent_profile: AgentProfile,
  effort?: AgentEffort
}

/** `manus-1.6-`, `2.0-`, `1.6` ... the version segment is ignored by the API and carries no information. */
const LEGACY_VERSION_PREFIX = /^(?:manus-)?\d+(?:\.\d+)*-?/;

/**
 * Normalize the profile reported by the API, which uses the legacy versioned form (`manus-1.6`,
 * `manus-1.6-lite`, `manus-1.6-max-high`; P0 T4, T5, T8). A bare version means `standard`.
 * Returns `undefined` for values this version does not know.
 */
export function parseAgentProfile(value: string | null | undefined): ParsedAgentProfile | undefined {
  if (value == null) return undefined;
  const rest = value.replace(LEGACY_VERSION_PREFIX, '');
  if (rest === '' || rest === 'standard') return { agent_profile: 'standard' };
  if (rest === 'lite') return { agent_profile: 'lite' };
  if (rest === 'max') return { agent_profile: 'max' };
  if (rest.startsWith('max-')) {
    const effort = rest.slice('max-'.length);
    if ((AGENT_EFFORTS as readonly string[]).includes(effort)) {
      return { agent_profile: 'max', effort: effort as AgentEffort };
    }
  }
  return undefined;
}
