import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';

/** The local server: what Claude Desktop, Claude Code and Cursor launch. */
export async function serveStdio() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
