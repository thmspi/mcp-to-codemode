import { expect, it } from 'vitest';
import { declarations, schemaType } from '../src/declarations.ts';

it('renders typed input/output, references, unions and safe descriptions', () => {
  expect(schemaType(false)).toBe('never');
  expect(schemaType(true)).toBe('unknown');
  expect(schemaType({ type: 'integer' })).toBe('number');
  expect(schemaType({ type: ['string', 'null'] })).toBe('string | null');
  expect(schemaType({ enum: ['a', 2] })).toBe('"a" | 2');
  expect(schemaType({ const: true })).toBe('true');
  expect(schemaType({ oneOf: [{ type: 'number' }, { type: 'boolean' }] })).toBe(
    '(number) | (boolean)',
  );
  expect(schemaType({ allOf: [{ type: 'number' }, { type: 'string' }] })).toBe(
    '(number) & (string)',
  );
  expect(schemaType({ type: 'array', items: { type: 'string' } })).toBe('Array<string>');
  expect(schemaType({ type: 'object', additionalProperties: { type: 'boolean' } })).toBe(
    '{ [key: string]: boolean; }',
  );
  expect(schemaType({ $ref: '#/$defs/foo', $defs: { foo: { type: 'string' } } })).toBe('string');
  expect(schemaType({ $ref: 'https://example.invalid' })).toBe('unknown');
  expect(schemaType({ $ref: '#/missing' })).toBe('unknown');
  expect(schemaType({ $ref: '#/$defs/a', $defs: { a: { $ref: '#/$defs/a' } } })).toBe('unknown');
  const declaration = declarations([
    {
      server: 'a-b',
      tool: {
        name: 'tool.name',
        description: 'read */ docs',
        inputSchema: {
          type: 'object',
          properties: { x: { type: 'number', description: 'Target' }, y: { type: 'string' } },
          required: ['x'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
      },
    },
  ]);
  expect(declaration).toContain('"a-b": {');
  expect(declaration).toContain('/** read * / docs */');
  expect(declaration).toContain(
    '"tool.name": (args: { /** Target */ "x": number; "y"?: string; }) => Promise<McpResult<{ "ok": boolean; }>>;',
  );
});
it('renders empty or unsupported schemas conservatively', () => {
  expect(schemaType({ enum: [] })).toBe('never');
  expect(schemaType({ anyOf: [] })).toBe('unknown');
  expect(schemaType({ type: 'object', properties: { x: { type: 'string' } } })).toBe(
    '{ "x"?: string; [key: string]: unknown; }',
  );
  expect(schemaType({ type: 'number' }, undefined, new Set(), 21)).toBe('unknown');
  expect(schemaType({ $ref: '#/foo/bar', foo: false })).toBe('unknown');
  expect(
    declarations([{ server: 's', tool: { name: 'x', inputSchema: { type: 'object' } } }]),
  ).toContain('Promise<McpResult<unknown>>');
});
it('emits deterministic declarations for names, descriptions and recursive references', () => {
  const schema = {
    type: 'object',
    properties: {
      'odd-name': {
        type: 'array',
        items: { $ref: '#/$defs/a~1b~0c' },
        description: 'First\r\nsecond */ end',
      },
      plain: { type: 'boolean' },
      any: {},
      none: false,
    },
    required: ['odd-name', 'plain'],
    additionalProperties: true,
    $defs: { 'a/b~c': { anyOf: [{ type: 'integer' }, { const: 'literal' }] } },
  };
  expect(schemaType(schema)).toBe(
    '{ /** First  second * / end */ "odd-name": Array<(number) | ("literal")>; "plain": boolean; "any"?: unknown; "none"?: never; [key: string]: unknown; }',
  );
  expect(schemaType({ type: 'array' })).toBe('Array<unknown>');
  expect(schemaType({ items: { type: 'boolean' } })).toBe('Array<boolean>');
  expect(schemaType({ properties: { x: { type: 'null' } } })).toBe(
    '{ "x"?: null; [key: string]: unknown; }',
  );
  expect(schemaType({ type: 'number' }, undefined, new Set(), 20)).toBe('number');
  expect(schemaType({ $ref: '#/foo', foo: { const: 42 } })).toBe('42');
  const tool = {
    name: 'z',
    description: 'multi\nline',
    inputSchema: { type: 'object', additionalProperties: false },
    outputSchema: { type: 'number' },
  };
  expect(
    declarations([
      { server: 'z', tool },
      { server: 'a', tool },
      {
        server: 'a',
        tool: { name: 'a', inputSchema: { type: 'object', additionalProperties: false } },
      },
    ]),
  ).toBe(
    `type McpResult<T> = { content: unknown[]; structuredContent?: T; isError: boolean };\ndeclare const codemode: {\n  "a": {\n    "a": (args: {  }) => Promise<McpResult<unknown>>;\n    /** multi line */\n    "z": (args: {  }) => Promise<McpResult<number>>;\n  };\n  "z": {\n    /** multi line */\n    "z": (args: {  }) => Promise<McpResult<number>>;\n  };\n};`,
  );
});
