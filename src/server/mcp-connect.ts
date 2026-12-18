import 'dotenv/config';
import { ACCESS_KEY, ROOT_DIR } from './config';
import {
  MCP_CLIENT_IDS,
  buildClientConfig,
  installClientConfig,
  type McpClientId,
  type McpConnectionInfo,
} from './mcp-clients';

function argValue(flag: string): string {
  const index = process.argv.indexOf(flag);
  if (index < 0) return '';
  return process.argv[index + 1] && !process.argv[index + 1].startsWith('--') ? process.argv[index + 1] : '';
}

function helpText(): string {
  return `Connect an MCP client to this virtual computer.

Usage:
  npm run mcp:connect -- --client <claude|cursor|vscode|claude-code|all>
  npm run mcp:connect -- --print

Clients:
  claude       Claude Desktop   (local stdio server, own browser profile)
  cursor       Cursor           (remote HTTP server, shares this app's live browser)
  vscode       VS Code          (remote HTTP server, writes .vscode/mcp.json in the project)
  claude-code  Claude Code      (remote HTTP server, writes .mcp.json in the project)
  all          Install for every client above

Options:
  --print      Show the configs and where they go, without writing files.
  --client X   Install for one client (or all).

The running app provides the HTTP endpoint; start it with "npm start" first.
`;
}

const port = Number(process.env.PORT) || 3000;
const publicUrl = process.env.PUBLIC_URL?.trim().replace(/\/+$/, '');
const url = publicUrl ? `${publicUrl}/mcp` : `http://localhost:${port}/mcp`;
const info: McpConnectionInfo = {
  projectRoot: ROOT_DIR,
  url,
  accessKey: ACCESS_KEY,
};

const clientArg = argValue('--client').trim().toLowerCase();
const wantsHelp = process.argv.includes('--help') || process.argv.includes('-h');
const printOnly = process.argv.includes('--print');

if (wantsHelp || (!clientArg && !printOnly)) {
  console.log(helpText());
  for (const id of MCP_CLIENT_IDS) {
    const config = buildClientConfig(id, info);
    console.log(`\n--- ${config.label} (${config.transport}) → ${config.configPath}\n${JSON.stringify(config.config, null, 2)}`);
  }
  process.exit(0);
}

if (printOnly && !clientArg) {
  console.log(`Free Computer MCP server URL: ${url}`);
  for (const id of MCP_CLIENT_IDS) {
    const config = buildClientConfig(id, info);
    console.log(`\n--- ${config.label} (${config.transport}) → ${config.configPath}\n${JSON.stringify(config.config, null, 2)}`);
  }
  process.exit(0);
}

const targets: McpClientId[] = clientArg === 'all' ? [...MCP_CLIENT_IDS] : [clientArg as McpClientId];
for (const target of targets) {
  if (!MCP_CLIENT_IDS.includes(target)) {
    console.error(`Unknown client "${clientArg}". Choose one of: ${MCP_CLIENT_IDS.join(', ')}, or all.`);
    process.exit(1);
  }
}

console.log('Free Computer · MCP connect');
console.log(`Server URL: ${url}`);

if (printOnly) {
  for (const target of targets) {
    const config = buildClientConfig(target, info);
    console.log(`\n--- ${config.label} (${config.transport}) → ${config.configPath}\n${JSON.stringify(config.config, null, 2)}`);
  }
  process.exit(0);
}

let failed = false;
for (const target of targets) {
  try {
    const result = installClientConfig(target, info);
    console.log(`\n✓ ${result.label}: wrote ${result.transport} config to ${result.configPath}`);
    if (result.backupPath) console.log(`  Previous file backed up to ${result.backupPath}`);
  } catch (err) {
    failed = true;
    console.error(`\n✗ ${target}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log('\nNext steps:');
console.log('1. Restart your MCP client app (or reload its MCP servers).');
console.log('2. Look for the "free-computer" server and its tools.');
console.log('   HTTP clients share this app\'s live browser, workspace, terminal, and Gmail login.');
console.log('   Claude Desktop uses the local stdio server with its own browser profile.');
if (failed) process.exit(1);
