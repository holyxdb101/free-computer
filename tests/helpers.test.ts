import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchUrl, isPrivateHost, assertSafeHttpUrl, resolveSmartInput } from '../src/server/browser';
import { ToolRegistry } from '../src/server/tools';

test('buildSearchUrl uses the virtual browser search engines', () => {
  assert.equal(buildSearchUrl('roblox video', 'youtube'), 'https://www.youtube.com/results?search_query=roblox%20video');
  assert.equal(buildSearchUrl('ai news', 'duckduckgo'), 'https://duckduckgo.com/?q=ai%20news&ia=web');
  assert.equal(buildSearchUrl('ai news', 'news'), 'https://news.google.com/search?q=ai%20news&hl=en-US&gl=US&ceid=US:en');
  assert.equal(buildSearchUrl('openai', 'google'), 'https://www.google.com/search?q=openai&hl=en');
  assert.equal(buildSearchUrl('openai', 'bing'), 'https://www.bing.com/search?q=openai');
  assert.throws(() => buildSearchUrl('   '), /Enter something to search for/);
});

test('resolveSmartInput handles URLs, bare domains, and search text', () => {
  assert.equal(resolveSmartInput('https://example.com/path?q=1'), 'https://example.com/path?q=1');
  assert.equal(resolveSmartInput('example.com'), 'https://example.com/');
  assert.equal(resolveSmartInput('en.wikipedia.org/wiki/OpenAI'), 'https://en.wikipedia.org/wiki/OpenAI');
  assert.equal(resolveSmartInput('example.com', 'youtube'), 'https://example.com/');
  assert.equal(resolveSmartInput('roblox gameplay', 'youtube'), 'https://www.youtube.com/results?search_query=roblox%20gameplay');
  assert.equal(resolveSmartInput('what is the weather today'), 'https://duckduckgo.com/?q=what%20is%20the%20weather%20today&ia=web');
});

test('private and unsafe addresses are blocked for the virtual browser', () => {
  for (const host of ['localhost', 'foo.localhost', '127.0.0.1', '10.0.0.5', '172.20.1.1', '192.168.1.1', '169.254.169.254', '100.64.1.2', '::1', 'fd00::1', 'service.internal', 'printer.local', '']) {
    assert.equal(isPrivateHost(host), true, `expected ${host} to be private`);
  }
  for (const host of ['example.com', '8.8.8.8', '1.1.1.1', 'youtube.com']) {
    assert.equal(isPrivateHost(host), false, `expected ${host} to be public`);
  }
  assert.equal(assertSafeHttpUrl('https://example.com/a'), 'https://example.com/a');
  assert.throws(() => assertSafeHttpUrl('file:///etc/passwd'), /Only normal http and https/);
  assert.throws(() => assertSafeHttpUrl('http://127.0.0.1:3000/'), /blocked for safety/);
  assert.throws(() => assertSafeHttpUrl('http://[::1]/'), /blocked for safety/);
  assert.throws(() => assertSafeHttpUrl('https://user:pass@example.com'), /embedded usernames or passwords/);
  assert.throws(() => assertSafeHttpUrl('not a url'), /not a valid web address/);
});

test('ToolRegistry validates inputs, reports unknown tools, and works without Gmail or a browser', async () => {
  const registry = new ToolRegistry({ browser: {} as any, gmail: {} as any });
  assert.equal(registry.list().length, 52);
  assert.deepEqual(registry.countByCategory(), { browser: 21, gmail: 13, code: 10, creative: 2, utility: 2, memory: 4 });

  const time = await registry.execute('get_current_time', { timezone: 'Europe/London' });
  assert.equal(Boolean(time.isError), false);
  assert.match(time.text, /Current time in Europe\/London:/);
  assert.match(time.text, /ISO \(UTC\): \d{4}-\d{2}-\d{2}T/);

  const badTz = await registry.execute('get_current_time', { timezone: 'Not/AZone' });
  assert.equal(badTz.isError, true);
  assert.match(badTz.text, /Unknown timezone/);

  const missing = await registry.execute('browser_search', {});
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Invalid input for browser_search: query/);

  const unknown = await registry.execute('does_not_exist', {});
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /Unknown tool/);

  const badYt = await registry.execute('youtube_transcript', { url: 'not a youtube link' });
  assert.equal(badYt.isError, true);
  assert.match(badYt.text, /does not look like a YouTube video/);
});

test('OpenAI tool schemas are valid JSON Schema objects with names', () => {
  const registry = new ToolRegistry({ browser: {} as any, gmail: {} as any });
  const tools = registry.openAiTools();
  assert.equal(tools.length, 52);
  const names = tools.map((tool) => tool.function.name);
  for (const extra of ['memory_save', 'memory_search', 'memory_list', 'memory_delete']) {
    assert.ok(names.includes(extra), `missing ${extra}`);
  }
  assert.ok(names.includes('browser_search'));
  assert.ok(names.includes('gmail_send_message'));
  assert.ok(names.includes('generate_image'));
  assert.ok(names.includes('youtube_transcript'));
  for (const extra of ['browser_console', 'browser_network', 'browser_find', 'computer_status']) {
    assert.ok(names.includes(extra), `missing ${extra}`);
  }
  for (const codeTool of [
    'file_list',
    'file_read',
    'file_write',
    'file_edit',
    'file_delete',
    'file_move',
    'file_make_dir',
    'file_search',
    'terminal_run',
    'sandbox_preview',
  ]) {
    assert.ok(names.includes(codeTool), `missing ${codeTool}`);
  }
  const search = tools.find((tool) => tool.function.name === 'browser_search');
  assert.ok(search);
  assert.equal(search.function.parameters.type, 'object');
  assert.deepEqual((search.function.parameters as any).required, ['query']);
  assert.equal((search.function.parameters as any).$schema, undefined, '$schema is removed for provider compatibility');
});
