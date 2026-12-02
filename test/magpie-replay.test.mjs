import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as field, varintField as uint } from '../native-wire/protobuf.mjs';
import { normalizeChatRequest, CANONICAL_BUILT } from '../src/openai-contract.mjs';

const wait = 'mcp__example_svc__worker_wait';
const read = 'mcp__example_svc__project_read';
const rejection = 'unsupported call: mcp__example_svcworker_wait';
const offered = [wait, read, 'tool_search', 'exec_command'];
const tools = offered.map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));
const user = content => ({ role: 'user', content });
const exchange = (id, name, content) => [
  { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] },
  { role: 'tool', tool_call_id: id, content },
];
const found = name => 'These tools are now available to call: ' + name;
const prepare = (messages, extra) => normalizeChatRequest({ model: 'gemini-neon', tools, messages: [user('original request'), ...messages], ...extra });
const names = body => body.tools.map(t => t.function.name);
const unavailable = exchange('failed', wait, rejection);

test('a linked dispatch rejection removes just that MCP tool; full history and siblings survive', () => {
  const result = prepare([...exchange('old', 'tool_search', found(wait)), ...unavailable, ...exchange('ok', read, 'project status')]);
  assert.deepEqual(names(result), [read, 'tool_search', 'exec_command']);
  const prompt = result[CANONICAL_BUILT].messages[0].content;
  assert.ok(prompt.includes(rejection) && prompt.includes('project status') && prompt.includes('original request'));
  assert.match(prompt, /rediscover/i);
  assert.equal(result.messages.find(m => m.tool_call_id === 'failed').content, rejection);
});
test('ordinary tool errors, another call, and quoted user text cannot invalidate a tool', () => {
  for (const history of [exchange('t', wait, 'timed out'), exchange('s', 'exec_command', rejection),
    [user(rejection)], exchange('w', wait, 'unsupported call: a_different_tool')]) {
    assert.deepEqual(names(prepare(history)), offered);
  }
  assert.deepEqual(names(prepare(unavailable, { tool_choice: { type: 'function', function: { name: wait } } })), offered);
});
test('only a later linked matching discovery restores the tool; one failed rediscovery retry per user turn', () => {
  for (const history of [exchange('s', 'tool_search', 'No tools matched the search.'),
    exchange('s', 'tool_search', found(wait + '_other')), exchange('s', read, found(wait))]) {
    assert.ok(!names(prepare([...unavailable, ...history])).includes(wait));
  }
  const rediscovered = [...unavailable, ...exchange('new', 'tool_search', found(wait))];
  assert.deepEqual(names(prepare(rediscovered)), offered);
  assert.deepEqual(names(prepare([...unavailable, ...exchange('blind-retry', wait, rejection), ...exchange('first-fresh-search', 'tool_search', found(wait))])), offered);
  const twice = [...rediscovered, ...exchange('again', wait, rejection)];
  assert.ok(!names(prepare([...twice, ...exchange('s2', 'tool_search', found(wait))])).includes(wait));
  assert.match(prepare(twice)[CANONICAL_BUILT].messages[0].content, /Rediscovery already failed/);
  assert.ok(names(prepare([...twice, user('check the updated catalog'), ...exchange('s3', 'tool_search', found(wait))])).includes(wait));
});

const reply = 'OK';
const frame = field(1003, field(1, Buffer.concat([
  field(1, Buffer.concat([field(1, Buffer.from('resp-1')), field(2, field(1, Buffer.from(reply)))])),
  uint(9, 1), field(30, Buffer.from('Used 4 Neon High model')), uint(41, 3), uint(42, 2),
])));
for (const stream of [false, true]) {
  test(`plugin fetch ${stream ? 'SSE' : 'JSON'}: estimated counts, unknown cache, no fabricated zero`, async () => {
    const fetch = createOpenCodeFetch({
      resolveAccessToken: async () => 'synthetic',
      openTurn: () => ({
        cancel() {}, getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 0, ended: true }),
        events: (async function* () { yield { type: 'frame', bytes: frame }; yield { type: 'end', httpStatus: 200, grpcStatus: 0 }; })(),
      }),
    });
    const res = await fetch(`${VIRTUAL_BASE_URL}/chat/completions`, { method: 'POST', body: JSON.stringify({
      model: 'gemini-neon', messages: [user('test')], stream, ...(stream ? { stream_options: { include_usage: true } } : {}),
    }) });
    assert.equal(res.status, 200);
    const usage = stream ? (await res.text()).split('\n').filter(s => s.startsWith('data: {')).map(s => JSON.parse(s.slice(6))).find(c => c.usage)?.usage : (await res.json()).usage;
    assert.ok(usage.prompt_tokens > 0 && usage.completion_tokens > 0);
    assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens);
    assert.equal(usage.estimated, true);
    assert.equal(usage.magpie_cache_unknown, true);
    assert.ok(!Object.hasOwn(usage, 'prompt_tokens_details'));
  });
}
