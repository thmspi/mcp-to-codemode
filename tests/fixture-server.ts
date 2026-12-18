import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'fixture', version: '1' });
server.registerTool(
  'echo',
  { inputSchema: z.object({ value: z.string() }), outputSchema: z.object({ value: z.string() }) },
  ({ value }) => ({ content: [{ type: 'text', text: value }], structuredContent: { value } }),
);
await server.connect(new StdioServerTransport());
