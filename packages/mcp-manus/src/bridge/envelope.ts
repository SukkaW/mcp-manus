import { appendArrayInPlace } from 'foxts/append-array-in-place';
import { castArray } from 'foxts/cast-array';
import { z } from 'zod';

/**
 * Manus has no waiting state for questions (P0 T6), so every task carries this bridge-owned
 * structured-output schema and declares its own outcome (design D9). The caller's `output_schema`
 * nests under `result`. The schema follows the Manus subset: every property required,
 * `additionalProperties: false`, nullable via type arrays, at most 5 nesting levels.
 */
export const ENVELOPE_OUTCOMES = ['done', 'needs_input', 'blocked'] as const;

/** The envelope takes one level, so the caller's schema may use the remaining four. */
export const MAX_RESULT_SCHEMA_DEPTH = 4;

export const envelopeSchema = z.object({
  outcome: z.enum(ENVELOPE_OUTCOMES),
  summary: z.string(),
  question: z.object({
    text: z.string(),
    options: z.array(z.string()),
    requires_human: z.boolean()
  }).nullable(),
  changed_files: z.array(z.string()),
  open_questions: z.array(z.string()),
  result: z.record(z.string(), z.unknown()).nullable().optional()
});
export type Envelope = z.infer<typeof envelopeSchema>;

export function buildEnvelopeSchema(resultSchema?: Record<string, unknown>): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    outcome: {
      type: 'string',
      enum: [...ENVELOPE_OUTCOMES],
      description: 'done: the task is finished. needs_input: you cannot continue without an answer from the caller; put the question in `question`. blocked: the task cannot be completed; say why in `summary`.'
    },
    summary: {
      type: 'string',
      description: 'What was done, the key findings, and where the output is. Written for the caller, not for the end user.'
    },
    question: {
      type: ['object', 'null'],
      description: 'Only when outcome is needs_input, otherwise null.',
      properties: {
        text: { type: 'string', description: 'The question.' },
        options: { type: 'array', items: { type: 'string' }, description: 'Answer options, empty for a free-text question.' },
        requires_human: {
          type: 'boolean',
          description: 'true when only the human user can answer: their preferences, accounts, logins, verification codes, payments, irreversible actions, or changes to scope, budget or time.'
        }
      },
      required: ['text', 'options', 'requires_human'],
      additionalProperties: false
    },
    changed_files: {
      type: 'array',
      items: { type: 'string' },
      description: 'Absolute paths of files you created, modified or deleted on the local machine. Empty for sandbox tasks.'
    },
    open_questions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Doubts or follow-ups that did not block completion.'
    }
  };
  if (resultSchema) {
    properties.result = resultSchema;
  }
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false
  };
}

/** Tolerant parse of `structured_output_result.value`; `undefined` when it is not the envelope. */
export function parseEnvelope(value: unknown): Envelope | undefined {
  const parsed = envelopeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The schema a local `$ref` (`#`, `#/$defs/x`) points to; undefined for any other reference. */
function resolveRef(root: unknown, ref: string): unknown {
  if (ref[0] !== '#') return undefined;
  let node = root;
  const tokens = ref.slice(1).split('/').slice(1);
  for (let i = 0, len = tokens.length; i < len; i++) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[decodeURIComponent(tokens[i]).replaceAll('~1', '/').replaceAll('~0', '~')];
  }
  return node;
}

const SUBSCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const;
const SUBSCHEMAS = ['additionalProperties', 'not', 'if', 'then', 'else', 'contains'] as const;
const SUBSCHEMA_MAPS = ['properties', 'patternProperties', 'dependentSchemas'] as const;

/**
 * Nesting depth of objects and arrays in a JSON Schema, counting the root object as 1. Every keyword that nests a
 * schema counts; a local `$ref` counts as the schema it points to, and one that refers back to itself has no limit (Infinity).
 */
export function schemaDepth(schema: unknown, root: unknown = schema, refs: ReadonlySet<string> = new Set()): number {
  if (schema === null || typeof schema !== 'object') return 0;
  const node = schema as Record<string, unknown>;
  const children: unknown[] = [];
  if (node.items !== undefined) appendArrayInPlace(children, castArray(node.items));
  for (let i = 0, len = SUBSCHEMA_MAPS.length; i < len; i++) {
    const map = node[SUBSCHEMA_MAPS[i]];
    if (map && typeof map === 'object') appendArrayInPlace(children, Object.values(map as Record<string, unknown>));
  }
  for (let i = 0, len = SUBSCHEMAS.length; i < len; i++) children.push(node[SUBSCHEMAS[i]]);
  for (let i = 0, len = SUBSCHEMA_LISTS.length; i < len; i++) {
    const list = node[SUBSCHEMA_LISTS[i]];
    if (Array.isArray(list)) appendArrayInPlace(children, list);
  }

  let deepest = 0;
  for (let i = 0, len = children.length; i < len; i++) deepest = Math.max(deepest, schemaDepth(children[i], root, refs));
  const isContainer = schemaHasContainerType(node.type);
  let depth = isContainer ? deepest + 1 : deepest;
  // A reference stands in for the schema at this level.
  if (typeof node.$ref === 'string') {
    if (refs.has(node.$ref)) return Infinity;
    depth = Math.max(depth, schemaDepth(resolveRef(root, node.$ref), root, new Set([...refs, node.$ref])));
  }
  return depth;
}

function schemaHasContainerType(type: unknown): boolean {
  return type === 'object' || type === 'array' || (Array.isArray(type) && (type.includes('object') || type.includes('array')));
}
