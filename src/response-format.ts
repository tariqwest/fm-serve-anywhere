import type { JsonSchema, ResponseFormat } from './types.js';

export type FmServeResponseFormat = {
  type: 'json_object';
  json_schema?: JsonSchema;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectDefinitionReferences(value: unknown, result: Set<string>, keyword: '$defs' | 'definitions'): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectDefinitionReferences(entry, result, keyword);
    return;
  }
  if (!isRecord(value)) return;

  if (typeof value.$ref === 'string') {
    const prefix = `#/${keyword}/`;
    if (value.$ref.startsWith(prefix)) {
      const token = value.$ref.slice(prefix.length).split('/')[0];
      result.add(decodeURIComponent(token).replace(/~1/g, '/').replace(/~0/g, '~'));
    }
  }
  for (const entry of Object.values(value)) collectDefinitionReferences(entry, result, keyword);
}

function cyclicDefinitions(schema: JsonSchema, keyword: '$defs' | 'definitions'): Set<string> {
  const definitions = isRecord(schema[keyword]) ? schema[keyword] : {};
  const references = new Map<string, Set<string>>();
  for (const [name, definition] of Object.entries(definitions)) {
    const targets = new Set<string>();
    collectDefinitionReferences(definition, targets, keyword);
    references.set(name, targets);
  }

  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];
  const cyclic = new Set<string>();
  const visit = (name: string): void => {
    if (state.get(name) === 'visited') return;
    if (state.get(name) === 'visiting') {
      const start = stack.lastIndexOf(name);
      for (const member of stack.slice(start)) cyclic.add(member);
      return;
    }

    state.set(name, 'visiting');
    stack.push(name);
    for (const target of references.get(name) ?? []) {
      if (references.has(target)) visit(target);
    }
    stack.pop();
    state.set(name, 'visited');
  };
  for (const name of references.keys()) visit(name);
  return cyclic;
}

function sanitizeSchema(schema: JsonSchema): JsonSchema {
  const cyclicDefinitionsByKeyword = {
    $defs: cyclicDefinitions(schema, '$defs'),
    definitions: cyclicDefinitions(schema, 'definitions'),
  };
  const active = new WeakSet<object>();

  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      if (active.has(value)) return undefined;
      active.add(value);
      const output = value.map(clean).filter((entry) => entry !== undefined);
      active.delete(value);
      return output;
    }
    if (!isRecord(value)) return value;
    if (active.has(value)) return undefined;

    active.add(value);
    const output: Record<string, unknown> = {};
    const properties = isRecord(value.properties) ? value.properties : undefined;
    for (const [key, entry] of Object.entries(value)) {
      if (key === '$schema') continue;
      if (key === 'additionalProperties' && entry === false) continue;
      if ((key === '$defs' || key === 'definitions') && isRecord(entry)) {
        const kept: Record<string, unknown> = {};
        const cyclic = cyclicDefinitionsByKeyword[key];
        for (const [name, definition] of Object.entries(entry)) {
          if (!cyclic.has(name)) kept[name] = clean(definition);
        }
        output[key] = kept;
        continue;
      }
      if (key === '$ref' && typeof entry === 'string') {
        const match = entry.match(/^#\/(\$defs|definitions)\/([^/]+)/);
        if (match && cyclicDefinitionsByKeyword[match[1] as '$defs' | 'definitions'].has(decodeURIComponent(match[2]))) continue;
      }
      if (key === 'required' && properties && Array.isArray(entry)) {
        const listed = entry.filter((name): name is string =>
          typeof name === 'string' && Object.hasOwn(properties, name),
        );
        output.required = [...new Set([...listed, ...Object.keys(properties)])];
        continue;
      }

      const cleaned = clean(entry);
      if (cleaned !== undefined) output[key] = cleaned;
    }
    if (properties && !Object.hasOwn(output, 'required')) {
      output.required = Object.keys(properties);
    }
    active.delete(value);
    return output;
  };

  return clean(schema) as JsonSchema;
}

/**
 * Convert the public response-format forms to fm serve's JSON-object wire shape
 * and remove schema constructs known to be rejected or unsafe by fm serve.
 */
export function sanitizeResponseFormat(format: ResponseFormat): FmServeResponseFormat {
  const supplied = format.json_schema;
  if (!supplied) return { type: 'json_object' };
  const schema = 'schema' in supplied && isRecord(supplied.schema)
    ? supplied.schema
    : supplied;
  return { type: 'json_object', json_schema: sanitizeSchema(schema as JsonSchema) };
}
