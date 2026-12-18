import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MCP_SERVER_NAME = 'free-computer';
export const MCP_CLIENT_IDS = ['claude', 'cursor', 'vscode', 'claude-code'] as const;
export type McpClientId = (typeof MCP_CLIENT_IDS)[number];

export interface McpConnectionInfo {
  projectRoot: string;
  url: string;
  accessKey: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}

export interface McpClientConfig {
  client: McpClientId;
  label: string;
  transport: 'http' | 'stdio';
  configPath: string;
  section: 'mcpServers' | 'servers';
  entry: Record<string, unknown>;
  config: Record<string, unknown>;
}

function platformOf(info: McpConnectionInfo): NodeJS.Platform {
  return info.platform ?? process.platform;
}

function homeOf(info: McpConnectionInfo): string {
  return info.homeDir ?? os.homedir();
}

function envOf(info: McpConnectionInfo): Record<string, string | undefined> {
  return info.env ?? process.env;
}

/** Stdio entry: starts the MCP server from the project folder on this machine. */
export function buildStdioEntry(info: McpConnectionInfo): Record<string, unknown> {
  const windows = platformOf(info) === 'win32';
  return windows
    ? { command: 'cmd', args: ['/c', 'npm', 'run', '--silent', 'mcp'], cwd: info.projectRoot }
    : { command: 'npm', args: ['run', '--silent', 'mcp'], cwd: info.projectRoot };
}

/** Streamable HTTP entry: shares the live app, browser, workspace, and Gmail login. */
export function buildHttpEntry(info: McpConnectionInfo, includeType = true): Record<string, unknown> {
  return {
    ...(includeType ? { type: 'http' } : {}),
    url: info.url,
    headers: { Authorization: `Bearer ${info.accessKey}` },
  };
}

export function resolveClientConfigPath(client: McpClientId, info: McpConnectionInfo): string {
  const platform = platformOf(info);
  const home = homeOf(info);
  const env = envOf(info);
  if (client === 'claude') {
    if (platform === 'win32') {
      const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
      return path.join(appData, 'Claude', 'claude_desktop_config.json');
    }
    if (platform === 'darwin') {
      return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    }
    return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude', 'claude_desktop_config.json');
  }
  if (client === 'cursor') return path.join(home, '.cursor', 'mcp.json');
  if (client === 'vscode') return path.join(info.projectRoot, '.vscode', 'mcp.json');
  return path.join(info.projectRoot, '.mcp.json');
}

export function buildClientConfig(client: McpClientId, info: McpConnectionInfo): McpClientConfig {
  const configPath = resolveClientConfigPath(client, info);
  if (client === 'claude') {
    const entry = buildStdioEntry(info);
    return {
      client,
      label: 'Claude Desktop',
      transport: 'stdio',
      configPath,
      section: 'mcpServers',
      entry,
      config: { mcpServers: { [MCP_SERVER_NAME]: entry } },
    };
  }
  if (client === 'cursor') {
    const entry = buildHttpEntry(info, false);
    return {
      client,
      label: 'Cursor',
      transport: 'http',
      configPath,
      section: 'mcpServers',
      entry,
      config: { mcpServers: { [MCP_SERVER_NAME]: entry } },
    };
  }
  if (client === 'vscode') {
    const entry = buildHttpEntry(info, true);
    return {
      client,
      label: 'VS Code',
      transport: 'http',
      configPath,
      section: 'servers',
      entry,
      config: { servers: { [MCP_SERVER_NAME]: entry } },
    };
  }
  const entry = buildHttpEntry(info, true);
  return {
    client,
    label: 'Claude Code',
    transport: 'http',
    configPath,
    section: 'mcpServers',
    entry,
    config: { mcpServers: { [MCP_SERVER_NAME]: entry } },
  };
}

/** Merge our server into an existing client config without touching other servers or keys. */
export function mergeClientConfig(
  existing: unknown,
  clientConfig: McpClientConfig,
  serverName = MCP_SERVER_NAME,
): Record<string, unknown> {
  const base =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const current = base[clientConfig.section];
  const servers =
    current && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  servers[serverName] = clientConfig.entry;
  base[clientConfig.section] = servers;
  return base;
}

export interface InstallResult {
  client: McpClientId;
  label: string;
  transport: 'http' | 'stdio';
  configPath: string;
  backupPath?: string;
  config: Record<string, unknown>;
}

export function installClientConfig(client: McpClientId, info: McpConnectionInfo): InstallResult {
  const clientConfig = buildClientConfig(client, info);
  fs.mkdirSync(path.dirname(clientConfig.configPath), { recursive: true });
  let existing: unknown = {};
  let backupPath: string | undefined;
  if (fs.existsSync(clientConfig.configPath)) {
    const raw = fs.readFileSync(clientConfig.configPath, 'utf8');
    try {
      existing = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      throw new Error(
        `The existing config at ${clientConfig.configPath} is not valid JSON. Fix or move it, then run this command again.`,
      );
    }
    backupPath = `${clientConfig.configPath}.bak`;
    fs.copyFileSync(clientConfig.configPath, backupPath);
  }
  const merged = mergeClientConfig(existing, clientConfig);
  fs.writeFileSync(clientConfig.configPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return {
    client,
    label: clientConfig.label,
    transport: clientConfig.transport,
    configPath: clientConfig.configPath,
    ...(backupPath ? { backupPath } : {}),
    config: clientConfig.config,
  };
}
