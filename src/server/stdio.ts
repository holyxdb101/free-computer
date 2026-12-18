import { applyLocalBrowserEnv } from './browser-env';
applyLocalBrowserEnv();

import 'dotenv/config';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { BrowserManager } from './browser';
import { MCP_PROFILE_DIR } from './config';
import { GmailService } from './gmail';
import { createMcpServer } from './mcp';
import { ToolRegistry } from './tools';

// stdout is the JSON-RPC channel for MCP stdio. Log only to stderr.
const browser = new BrowserManager({
  headless: process.env.HEADLESS !== 'false',
  enableScreencast: false,
  profileDir: MCP_PROFILE_DIR,
  onEvent: (event) => {
    if (event.type === 'error') console.error(`[free-computer] ${event.message}`);
  },
});
const gmail = new GmailService();
const registry = new ToolRegistry({ browser, gmail });

const handle = serveStdio(() => createMcpServer(registry));
console.error(
  `[free-computer] MCP stdio server ready with ${registry.list().length} tools. The virtual browser starts when the first browser tool runs.`,
);

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await handle.close().catch(() => undefined);
  await browser.destroy().catch(() => undefined);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.stdin.on('end', () => void shutdown());
