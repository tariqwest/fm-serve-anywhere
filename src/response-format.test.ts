import { describe, expect, it } from 'vitest';
import { sanitizeResponseFormat } from './response-format.js';

describe('sanitizeResponseFormat', () => {
  it('converts structured formats to fm serve json_object and sanitizes schema fields', () => {
    expect(sanitizeResponseFormat({
      type: 'json_schema',
      json_schema: {
        name: 'answer',
        schema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { answer: { type: 'string' }, confidence: { type: 'number' } },
          required: ['answer'],
          additionalProperties: false,
        },
      },
    })).toEqual({
      type: 'json_object',
      json_schema: {
        type: 'object',
        properties: { answer: { type: 'string' }, confidence: { type: 'number' } },
        required: ['answer', 'confidence'],
      },
    });
  });

  it('removes recursive $defs and references to them while retaining safe definitions', () => {
    expect(sanitizeResponseFormat({
      type: 'json_object',
      json_schema: {
        type: 'object',
        properties: { node: { $ref: '#/$defs/Node' } },
        $defs: {
          Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } },
          Label: { type: 'string' },
        },
      },
    })).toEqual({
      type: 'json_object',
      json_schema: {
        type: 'object',
        properties: { node: {} },
        $defs: { Label: { type: 'string' } },
        required: ['node'],
      },
    });
  });

  it('removes recursive references under definitions as well as $defs', () => {
    expect(sanitizeResponseFormat({
      type: 'json_object',
      json_schema: {
        type: 'object',
        properties: { node: { $ref: '#/definitions/Node' } },
        definitions: {
          Node: { type: 'object', properties: { next: { $ref: '#/definitions/Node' } } },
          Label: { type: 'string' },
        },
      },
    })).toEqual({
      type: 'json_object',
      json_schema: {
        type: 'object',
        properties: { node: {} },
        definitions: { Label: { type: 'string' } },
        required: ['node'],
      },
    });
  });

  it('allows json_object without a schema', () => {
    expect(sanitizeResponseFormat({ type: 'json_object' })).toEqual({ type: 'json_object' });
  });

  it('does not recurse forever on cyclic JavaScript objects', () => {
    const cyclic: Record<string, unknown> = { type: 'object' };
    cyclic.self = cyclic;
    expect(sanitizeResponseFormat({ type: 'json_object', json_schema: cyclic })).toEqual({
      type: 'json_object',
      json_schema: { type: 'object' },
    });
  });
});
