import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runAgent, listModels, AgentConfigError } from '../src/server/ai';
import type { AIConfig } from '../src/server/config';
import type { ToolRegistry } from '../src/server/tools';

type AnyTool = { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } };
type MockMessage = { role: string; content: any; tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[]; tool_call_id?: string };

function baseConfig(baseUrl: string): AIConfig {
  return {
    provider: 'custom',
    baseUrl,
    apiKey: 'mock-key',
    model: 'mock-model',
    vision: true,
    maxSteps: 8,
    temperature: 0.2,
  };
}

function fakeRegistry(): ToolRegistry & { calls: { name: string; args: any }[] } {
  const calls: { name: string; args: any }[] = [];
  const tool = (name: string): AnyTool => ({
    type: 'function',
    function: { name, description: name, parameters: { type: 'object', properties: {} } },
  });
  const registry = {
    calls,
    openAiTools: () => [tool('first_tool'), tool('second_tool'), tool('picture_tool')],
    execute: async (name: string, args: any) => {
      calls.push({ name, args });
      if (name === 'picture_tool') {
        return {
          text: 'Picture created.',
          summary: 'Created picture',
          images: [{ data: 'AAAA', mime: 'image/jpeg', label: 'test.jpg' }],
        };
      }
      return { text: `${name} result for ${JSON.stringify(args)}`, summary: `Ran ${name}` };
    },
  };
  return registry as unknown as ToolRegistry & { calls: { name: string; args: any }[] };
}

test('runAgent executes parallel tools in order, attaches images after all tool results, and returns the answer', async () => {
  const seenRequests: { messages: MockMessage[]; tools: number; auth?: string }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenRequests.push({ messages: body.messages, tools: (body.tools || []).length, auth: req.headers.authorization });
      const step = seenRequests.length;
      let message: Record<string, unknown>;
      if (step === 1) {
        message = {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_a', type: 'function', function: { name: 'first_tool', arguments: '{"value":1}' } },
            { id: 'call_b', type: 'function', function: { name: 'second_tool', arguments: '{"value":2}' } },
            { id: 'call_c', type: 'function', function: { name: 'picture_tool', arguments: '{}' } },
          ],
        };
      } else if (step === 2) {
        message = {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_d', type: 'function', function: { name: 'first_tool', arguments: '{"again":true}' } }],
        };
      } else {
        message = { role: 'assistant', content: 'All done: **finished** in the test.' };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `mock-${step}`,
          object: 'chat.completion',
          choices: [{ index: 0, message, finish_reason: step === 3 ? 'stop' : 'tool_calls' }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const registry = fakeRegistry();
  const events: string[] = [];
  try {
    const answer = await runAgent({
      ai: { ...baseConfig(baseUrl), maxSteps: 2 },
      registry,
      history: [{ role: 'user', content: 'earlier question' }, { role: 'assistant', content: 'earlier answer' }],
      prompt: 'Do the test task',
      signal: new AbortController().signal,
      emit: (event) => events.push(event.type === 'tool_start' || event.type === 'tool_end' ? `${event.type}:${event.name}` : event.type),
    });

    assert.equal(answer, 'All done: **finished** in the test.');
    assert.equal(seenRequests.length, 3);
    assert.equal(seenRequests[0].tools, 3);
    assert.equal(seenRequests[0].auth, 'Bearer mock-key');
    assert.equal(seenRequests[2].tools, 0, 'final assistant turn should not offer tools');
    assert.deepEqual(
      registry.calls.map((call) => call.name),
      ['first_tool', 'second_tool', 'picture_tool', 'first_tool'],
    );
    assert.deepEqual(registry.calls[1].args, { value: 2 });

    // After parallel tool calls, every tool message must come before the user image message.
    const secondMessages = seenRequests[1].messages;
    const assistantIndex = secondMessages.findIndex((m) => m.role === 'assistant' && m.tool_calls?.length === 3);
    assert.ok(assistantIndex >= 0);
    const after = secondMessages.slice(assistantIndex + 1, assistantIndex + 4);
    assert.deepEqual(after.map((m) => m.role), ['tool', 'tool', 'tool']);
    assert.deepEqual(after.map((m) => m.tool_call_id), ['call_a', 'call_b', 'call_c']);
    const imageMessage = secondMessages[secondMessages.length - 1];
    assert.equal(imageMessage.role, 'user');
    assert.ok(Array.isArray(imageMessage.content));
    assert.ok(imageMessage.content.some((part: any) => part.type === 'image_url' && String(part.image_url.url).startsWith('data:image/jpeg;base64,')));
    // The next assistant tool call comes after the image message, not interleaved with tools.
    const thirdMessages = seenRequests[2].messages;
    const secondAssistantIndex = thirdMessages.findIndex((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_d');
    assert.ok(secondAssistantIndex >= 0);
    assert.equal(thirdMessages[secondAssistantIndex + 1].role, 'tool');
    assert.equal(thirdMessages[secondAssistantIndex + 1].tool_call_id, 'call_d');
    assert.equal(thirdMessages[thirdMessages.length - 1].role, 'user');
    assert.match(String(thirdMessages[thirdMessages.length - 1].content), /reached the tool step limit/);

    assert.equal(events.filter((e) => e === 'tool_start:first_tool').length, 2);
    assert.equal(events.filter((e) => e === 'tool_end:picture_tool').length, 1);
    assert.ok(events.includes('step'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runAgent rejects unconfigured cloud providers before any network request', async () => {
  const registry = fakeRegistry();
  await assert.rejects(
    () =>
      runAgent({
        ai: { ...baseConfig('https://openrouter.ai/api/v1'), provider: 'openrouter', apiKey: '' },
        registry,
        history: [],
        prompt: 'hello',
        signal: new AbortController().signal,
        emit: () => undefined,
      }),
    (err: unknown) => err instanceof AgentConfigError && /API key/.test((err as Error).message),
  );
  assert.equal(registry.calls.length, 0);
});

test('listModels returns OpenAI-compatible model ids from a custom endpoint', async () => {
  const server = http.createServer((req, res) => {
    const ok = req.url === '/v1/models' && req.headers.authorization === 'Bearer abc';
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? { data: [{ id: 'alpha' }, { id: 'beta' }] } : { error: { message: 'bad key' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const base = `http://127.0.0.1:${address.port}/v1`;
    const result = await listModels({ provider: 'custom', baseUrl: base, apiKey: 'abc' });
    assert.deepEqual(result.models, ['alpha', 'beta']);
    await assert.rejects(() => listModels({ provider: 'custom', baseUrl: base, apiKey: 'wrong' }), /HTTP 401/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
