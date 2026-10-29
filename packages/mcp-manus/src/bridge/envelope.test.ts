import { describe, it } from 'mocha';
import { expect } from 'earl';
import { buildEnvelopeSchema, MAX_RESULT_SCHEMA_DEPTH, parseEnvelope, schemaDepth } from './envelope';

describe('bridge/envelope', () => {
  it('builds a schema that follows the Manus subset', () => {
    const schema = buildEnvelopeSchema() as { type: string, properties: Record<string, unknown>, required: string[], additionalProperties: boolean };
    expect(schema.type).toEqual('object');
    expect(schema.additionalProperties).toEqual(false);
    expect(schema.required.sort()).toEqual(Object.keys(schema.properties).sort());
    expect(Object.keys(schema.properties).includes('result')).toEqual(false);
    const question = schema.properties.question as { type: string[], required: string[], additionalProperties: boolean };
    expect(question.type).toEqual(['object', 'null']);
    expect(question.additionalProperties).toEqual(false);
    expect(question.required.sort()).toEqual(['options', 'requires_human', 'text']);
  });

  it('nests the caller schema under result', () => {
    const caller = { type: 'object', properties: { doubled: { type: 'integer' } }, required: ['doubled'], additionalProperties: false };
    const schema = buildEnvelopeSchema(caller) as { properties: Record<string, unknown>, required: string[] };
    expect(schema.properties.result).toEqual(caller);
    expect(schema.required.includes('result')).toEqual(true);
  });

  it('parses an envelope value and rejects other shapes', () => {
    expect(parseEnvelope({ outcome: 'needs_input', summary: 's', question: { text: 'Which?', options: ['a', 'b'], requires_human: true }, changed_files: [], open_questions: [], result: { doubled: 2 } }))
      .toEqual({ outcome: 'needs_input', summary: 's', question: { text: 'Which?', options: ['a', 'b'], requires_human: true }, changed_files: [], open_questions: [], result: { doubled: 2 } });
    expect(parseEnvelope({ primes: [2, 3] })).toEqual(undefined);
    expect(parseEnvelope('text')).toEqual(undefined);
  });

  it('measures schema nesting depth', () => {
    expect(schemaDepth({ type: 'object', properties: { a: { type: 'string' } } })).toEqual(1);
    expect(schemaDepth({ type: 'object', properties: { a: { type: 'array', items: { type: 'object', properties: { b: { type: 'string' } } } } } })).toEqual(3);
    expect(schemaDepth({ type: 'object', properties: { a: { anyOf: [{ type: 'null' }, { type: 'object', properties: {} }] } } })).toEqual(2);
    expect(MAX_RESULT_SCHEMA_DEPTH).toEqual(4);
  });
});
