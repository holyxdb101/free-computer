import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tempData = '';
let sandbox: typeof import('../src/server/sandbox');
let workspace = '';

before(async () => {
  tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-sandbox-test-'));
  process.env.DATA_DIR = tempData;
  process.env.PUBLIC_URL = 'http://test.local';
  sandbox = await import('../src/server/sandbox');
  workspace = path.join(tempData, 'workspace');
});

after(() => {
  if (tempData) fs.rmSync(tempData, { recursive: true, force: true });
});

test('file tools create, read, edit, search, move, list, and delete workspace files', () => {
  const html = '<!doctype html>\n<html>\n<body>\n<h1>Hello</h1>\n</body>\n</html>\n';
  const created = sandbox.writeWorkspaceFile({ path: 'site/index.html', content: html });
  assert.equal(created.path, 'site/index.html');
  assert.equal(created.created, true);
  assert.match(created.lines.toString(), /7/);

  const read = sandbox.readWorkspaceFile({ path: 'site/index.html', startLine: 4, endLine: 4 });
  assert.equal(read.totalLines, 7);
  assert.equal(read.startLine, 4);
  assert.equal(read.endLine, 4);
  assert.match(read.content, /4 \| <h1>Hello<\/h1>/);
  assert.doesNotMatch(read.content, /<\/body>/);
  assert.equal(read.truncated, true);

  sandbox.writeWorkspaceFile({ path: 'site/style.css', content: 'body { color: red; }\n' });
  sandbox.writeWorkspaceFile({ path: 'site/app.js', content: "console.log('Hello from the sandbox');\n" });

  const edited = sandbox.editWorkspaceFile({ path: 'site/index.html', oldText: '<h1>Hello</h1>', newText: '<h1>Welcome</h1>' });
  assert.equal(edited.replaced, 1);
  assert.match(sandbox.readWorkspaceFile({ path: 'site/index.html' }).content, /Welcome/);

  assert.throws(
    () => sandbox.editWorkspaceFile({ path: 'site/index.html', oldText: 'missing text', newText: 'x' }),
    /oldText was not found/,
  );

  sandbox.writeWorkspaceFile({ path: 'notes/todo.md', content: '- buy milk\n- ship code\n' });
  const append = sandbox.writeWorkspaceFile({ path: 'notes/todo.md', content: '- test the app\n', append: true });
  assert.equal(append.created, false);
  assert.match(sandbox.readWorkspaceFile({ path: 'notes/todo.md' }).content, /test the app/);

  const search = sandbox.searchWorkspace({ query: 'sandbox', path: 'site' });
  assert.ok(search.matches.some((m) => m.path === 'site/app.js' && m.line === 1));
  assert.ok(search.matches.some((m) => m.path === 'site/index.html') === false);

  const folder = sandbox.makeWorkspaceDir({ path: 'assets/images' });
  assert.equal(folder.path, 'assets/images');
  assert.equal(folder.created, true);

  const moved = sandbox.moveWorkspacePath({ from: 'notes/todo.md', to: 'notes/checklist.md' });
  assert.equal(moved.to, 'notes/checklist.md');
  assert.throws(() => sandbox.moveWorkspacePath({ from: 'site/app.js', to: 'notes/checklist.md' }), /already exists/);

  const listed = sandbox.listWorkspace({ path: 'site', recursive: true });
  const paths = listed.entries.map((entry) => entry.path);
  assert.ok(paths.includes('site/index.html'));
  assert.ok(paths.includes('site/style.css'));
  assert.ok(paths.includes('site/app.js'));

  assert.throws(() => sandbox.deleteWorkspacePath({ path: 'site' }), /not empty/);
  const deletedDir = sandbox.deleteWorkspacePath({ path: 'site', recursive: true });
  assert.equal(deletedDir.type, 'directory');
  assert.equal(fs.existsSync(path.join(workspace, 'site')), false);

  const deletedFile = sandbox.deleteWorkspacePath({ path: 'notes/checklist.md' });
  assert.equal(deletedFile.type, 'file');
});

test('file tools reject traversal, absolute paths, and symlink escapes', () => {
  assert.throws(() => sandbox.resolveWorkspacePath('../config.json'), /Parent-folder paths/);
  assert.throws(() => sandbox.resolveWorkspacePath('site/../../secret.txt'), /Parent-folder paths/);
  assert.throws(() => sandbox.resolveWorkspacePath('/etc/passwd'), /relative to the coding workspace/);
  assert.throws(() => sandbox.readWorkspaceFile({ path: '../outside.txt' }), /Parent-folder paths/);
  assert.throws(() => sandbox.writeWorkspaceFile({ path: '/tmp/escape.txt', content: 'x' }), /relative to the coding workspace/);
  assert.throws(() => sandbox.deleteWorkspacePath({ path: '' }), /required/);

  const linkPath = path.join(workspace, 'escape-link');
  try {
    fs.symlinkSync(tempData, linkPath, 'dir');
  } catch {
    return; // Symlinks are unavailable on some Windows setups.
  }
  try {
    assert.throws(() => sandbox.resolveWorkspacePath('escape-link/config.json'), /Symbolic links are not allowed/);
    assert.throws(() => sandbox.writeWorkspaceFile({ path: 'escape-link/new.txt', content: 'x' }), /Symbolic links are not allowed/);
  } finally {
    fs.rmSync(linkPath, { force: true });
  }
});

test('preview links are signed, can be verified, and reject tampering or non-HTML files', () => {
  sandbox.writeWorkspaceFile({ path: 'preview/index.html', content: '<h1>Preview</h1>' });
  sandbox.writeWorkspaceFile({ path: 'preview/notes.txt', content: 'plain text' });
  const preview = sandbox.createPreviewLink('preview/index.html');
  assert.equal(preview.path, 'preview/index.html');
  assert.match(preview.url, /^http:\/\/test\.local\/preview\//);
  const token = preview.url.split('/preview/')[1].split('/')[0];
  assert.equal(sandbox.verifyPreviewToken(token).ok, true);
  assert.equal(sandbox.verifyPreviewToken(`${token}x`).ok, false);
  assert.equal(sandbox.verifyPreviewToken('not-a-token').ok, false);
  assert.throws(() => sandbox.createPreviewLink('preview/notes.txt'), /HTML files/);
  assert.throws(() => sandbox.createPreviewLink('../outside.html'), /Parent-folder paths/);
});

test('terminal runs inside the workspace, changes folders safely, and blocks escapes', async () => {
  sandbox.writeWorkspaceFile({ path: 'app/server.js', content: "console.log('server-file');\n" });
  const version = await sandbox.runTerminalCommand({ command: 'node --version' });
  assert.equal(version.ok, true);
  assert.match(version.stdout, /^v\d+\./);

  const nodeRun = await sandbox.runTerminalCommand({ command: `node -e "console.log('sandbox-ok')"` });
  assert.equal(nodeRun.ok, true);
  assert.match(nodeRun.stdout, /sandbox-ok/);

  const create = await sandbox.runTerminalCommand({ command: `node -e "require('fs').writeFileSync('from-terminal.txt','hi')"` });
  assert.equal(create.ok, true);
  assert.equal(fs.readFileSync(path.join(workspace, 'from-terminal.txt'), 'utf8'), 'hi');

  const nonZero = await sandbox.runTerminalCommand({ command: `node -e "process.exit(3)"` });
  assert.equal(nonZero.ok, false);
  assert.equal(nonZero.exitCode, 3);

  const cd = await sandbox.runTerminalCommand({ command: 'cd app' });
  assert.equal(cd.ok, true);
  assert.equal(cd.changedCwd, true);
  assert.equal(cd.cwd, 'app');
  const inside = await sandbox.runTerminalCommand({ command: 'node server.js', cwd: 'app' });
  assert.equal(inside.ok, true);
  assert.match(inside.stdout, /server-file/);

  const cdUp = await sandbox.runTerminalCommand({ command: 'cd ..', cwd: 'app' });
  assert.equal(cdUp.ok, true);
  assert.equal(cdUp.cwd, '.');
  const cdEscape = await sandbox.runTerminalCommand({ command: 'cd ..' });
  assert.equal(cdEscape.ok, false);
  assert.match(cdEscape.stderr, /inside the coding workspace/);

  for (const blocked of [
    'cat ../config.json',
    'cat /etc/passwd',
    'cat .env',
    'cat .data/config.json',
    'printenv',
    'ps aux',
    'sudo ls',
    'curl http://127.0.0.1:3000/api/status',
  ]) {
    const result = await sandbox.runTerminalCommand({ command: blocked });
    assert.equal(result.ok, false, `expected command to be blocked: ${blocked}`);
    assert.ok(result.stderr.length > 0);
  }

  // /dev/null stays usable for normal shell redirection.
  const redirect = await sandbox.runTerminalCommand({ command: 'ls 2>/dev/null' });
  assert.equal(redirect.ok, true);

  const timedOut = await sandbox.runTerminalCommand({ command: `node -e "setTimeout(() => {}, 5000)"`, timeoutMs: 350 });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.ok, false);
  assert.ok(timedOut.durationMs < 4500, `timeout took too long: ${timedOut.durationMs}ms`);
});
