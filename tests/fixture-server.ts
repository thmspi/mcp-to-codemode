import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

if (
  process.argv.includes('argument with spaces') &&
  process.env.M2C_TEST_TOKEN !== 'value with spaces'
)
  throw new Error('Missing fixture environment');

const server = new McpServer({ name: 'fixture', version: '1' });
server.registerTool(
  'echo',
  { inputSchema: z.object({ value: z.string() }), outputSchema: z.object({ value: z.string() }) },
  ({ value }) => ({ content: [{ type: 'text', text: value }], structuredContent: { value } }),
);
await server.connect(new StdioServerTransport());
