import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildClientConfig, buildStdioEntry, mergeClientConfig, resolveClientConfigPath } from '../src/server/mcp-clients';

const info = {
  projectRoot: '/home/sam/free-computer',
  url: 'http://localhost:3000/mcp',
  accessKey: 'fc_test_key',
  platform: 'linux' as NodeJS.Platform,
  homeDir: '/home/sam',
  env: {},
};

test('MCP client configs use the right transport and endpoint for each client', () => {
  const claude = buildClientConfig('claude', info);
  assert.equal(claude.transport, 'stdio');
  assert.equal(claude.section, 'mcpServers');
  assert.equal(claude.configPath, '/home/sam/.config/Claude/claude_desktop_config.json');
  assert.deepEqual(claude.config, {
    mcpServers: { 'free-computer': { command: 'npm', args: ['run', '--silent', 'mcp'], cwd: info.projectRoot } },
  });

  const cursor = buildClientConfig('cursor', info);
  assert.equal(cursor.transport, 'http');
  assert.equal(cursor.configPath, '/home/sam/.cursor/mcp.json');
  assert.deepEqual(cursor.config, {
    mcpServers: {
      'free-computer': { url: 'http://localhost:3000/mcp', headers: { Authorization: 'Bearer fc_test_key' } },
    },
  });

  const vscode = buildClientConfig('vscode', info);
  assert.equal(vscode.section, 'servers');
  assert.equal(vscode.configPath, path.join(info.projectRoot, '.vscode', 'mcp.json'));
  assert.deepEqual(vscode.config, {
    servers: {
      'free-computer': {
        type: 'http',
        url: 'http://localhost:3000/mcp',
        headers: { Authorization: 'Bearer fc_test_key' },
      },
    },
  });

  const claudeCode = buildClientConfig('claude-code', info);
  assert.equal(claudeCode.section, 'mcpServers');
  assert.equal(claudeCode.configPath, path.join(info.projectRoot, '.mcp.json'));
});

test('Windows Claude Desktop uses cmd and APPDATA', () => {
  const win = {
    ...info,
    platform: 'win32' as NodeJS.Platform,
    homeDir: 'C:\\Users\\Sam',
    env: { APPDATA: 'C:\\Users\\Sam\\AppData\\Roaming' },
  };
  assert.deepEqual(buildStdioEntry(win), {
    command: 'cmd',
    args: ['/c', 'npm', 'run', '--silent', 'mcp'],
    cwd: info.projectRoot,
  });
  assert.equal(resolveClientConfigPath('claude', win), path.join('C:\\Users\\Sam\\AppData\\Roaming', 'Claude', 'claude_desktop_config.json'));
});

test('mergeClientConfig keeps other servers and top-level keys', () => {
  const cursor = buildClientConfig('cursor', info);
  const existing = { mcpServers: { other: { command: 'other-mcp' } }, theme: 'dark' };
  const merged = mergeClientConfig(existing, cursor);
  assert.equal(merged.theme, 'dark');
  assert.deepEqual(Object.keys(merged.mcpServers as object).sort(), ['free-computer', 'other']);
  assert.deepEqual((merged.mcpServers as any).other, { command: 'other-mcp' });
  assert.equal((merged.mcpServers as any)['free-computer'].url, 'http://localhost:3000/mcp');
  // The original object is not mutated.
  assert.deepEqual(Object.keys(existing.mcpServers), ['other']);
});
