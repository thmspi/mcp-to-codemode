export type JsonSchema = Record<string, unknown> | boolean;
export interface ToolDefinition {
  name: string;
  description?: string;
  title?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: unknown;
}
const literal = (value: unknown) => JSON.stringify(value);
const comment = (value: string) => value.replaceAll('*/', '* /').replace(/[\r\n]/g, ' ');
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function schemaType(
  schema: unknown,
  root: unknown = schema,
  seen = new Set<string>(),
  depth = 0,
): string {
  if (schema === false) return 'never';
  if (!object(schema) || depth > 20) return 'unknown';
  const recurse = (value: unknown) => schemaType(value, root, seen, depth + 1);
  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref;
    if (!ref.startsWith('#/') || seen.has(ref)) return 'unknown';
    let target: unknown = root;
    for (const part of ref.slice(2).split('/')) {
      if (!object(target)) return 'unknown';
      target = target[part.replaceAll('~1', '/').replaceAll('~0', '~')];
    }
    return schemaType(target, root, new Set([...seen, ref]), depth + 1);
  }
  if (Object.hasOwn(schema, 'const')) return literal(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map(literal).join(' | ') || 'never';
  for (const [key, delimiter] of [
    ['oneOf', ' | '],
    ['anyOf', ' | '],
    ['allOf', ' & '],
  ]) {
    const variants = schema[key];
    if (Array.isArray(variants))
      return variants.map((value) => `(${recurse(value)})`).join(delimiter) || 'unknown';
  }
  const kind = schema.type;
  if (Array.isArray(kind)) return kind.map((type) => recurse({ ...schema, type })).join(' | ');
  if (kind === 'object' || object(schema.properties)) {
    const properties = object(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(properties).map(([name, value]) => {
      const description =
        object(value) && typeof value.description === 'string'
          ? `/** ${comment(value.description)} */ `
          : '';
      return `${description}${literal(name)}${required.has(name) ? '' : '?'}: ${recurse(value)};`;
    });
    if (schema.additionalProperties !== false)
      entries.push(
        `[key: string]: ${entries.length ? 'unknown' : recurse(schema.additionalProperties ?? true)};`,
      );
    return `{ ${entries.join(' ')} }`;
  }
  if (kind === 'array' || Object.hasOwn(schema, 'items')) return `Array<${recurse(schema.items)}>`;
  if (kind === 'integer' || kind === 'number') return 'number';
  if (kind === 'string' || kind === 'boolean' || kind === 'null') return kind;
  return 'unknown';
}
export function declarations(tools: { server: string; tool: ToolDefinition }[]): string {
  const grouped = new Map<string, ToolDefinition[]>();
  for (const { server, tool } of tools) grouped.set(server, [...(grouped.get(server) ?? []), tool]);
  const lines = [
    'type McpResult<T> = { content: unknown[]; structuredContent?: T; isError: boolean };',
    'declare const codemode: {',
  ];
  for (const [server, entries] of [...grouped].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  ${literal(server)}: {`);
    for (const tool of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (tool.description) lines.push(`    /** ${comment(tool.description)} */`);
      lines.push(
        `    ${literal(tool.name)}: (args: ${schemaType(tool.inputSchema)}) => Promise<McpResult<${schemaType(tool.outputSchema)}>>;`,
      );
    }
    lines.push('  };');
  }
  lines.push('};');
  return lines.join('\n');
}
