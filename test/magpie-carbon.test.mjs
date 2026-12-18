import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { OPENCODE_MODELS, filterOpenCodeModels, VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as field, varintField as uint } from '../native-wire/protobuf.mjs';
import { normalizeChatRequest } from '../src/openai-contract.mjs';

const headers = { 'x-magpie-caller-agent': 'codex', 'x-magpie-session': '00000000-0000-4000-a000-000000000089' };
const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
const user = { role: 'user', content: 'test' };
const handle = field(1,Buffer.from('fixture-handle'));
function mock(tier, reply) {
  const requests = [];
  const fetch = createOpenCodeFetch({
    resolveAccessToken: async () => ({ accessToken:'synthetic', accountEpoch:1, subscriptionTier:tier }),
    openTurn: (_token, opts) => {
      requests.push(opts);
      const { mode, label, text } = reply(requests.length);
      const frame = field(1003, field(1, Buffer.concat([
        field(1, Buffer.concat([field(1, Buffer.from('rid')), field(2, field(1, Buffer.from(text)))])),
        uint(9,1), field(30,Buffer.from(`Used 4 ${label} model`)), uint(41,mode), uint(42,2),
      ])));
      return { cancel() {}, getSafeStatus: () => ({requestBytes:160}), events: (async function* () {
        yield { type:'frame', bytes:field(1014, field(1,handle)) };
        yield { type:'frame', bytes:frame };
        yield { type:'end', httpStatus:200, grpcStatus:0 };
      })() };
    },
  });
  return { requests, send: (model, messages=[user], stream=false) => fetch(`${VIRTUAL_BASE_URL}/chat/completions`, {
    method:'POST', headers, body:JSON.stringify({ model,messages,tools,stream }),
  }) };
}
test('Carbon uses mode 8 and verified Carbon for both the tool call and its continuation; switching to Neon never inherits its parent', async () => {
  const client = mock('pro', n => n === 3 ? { mode:3,label:'Neon',text:'NEON' } : {
    mode:8,label:'Carbon',text:n === 1 ? '```tool_call\n{"name":"lookup","arguments":{}}\n```' : 'DONE',
  });
  const first = await client.send('gemini-carbon');
  assert.equal(first.status,200);
  const { message } = (await first.json()).choices[0];
  assert.equal(message.tool_calls[0].function.name,'lookup');
  const history = [user, message, { role:'tool',tool_call_id:message.tool_calls[0].id,content:'LOCAL' }];
  const second = await client.send('gemini-carbon',history);
  assert.equal(second.status,200);
  assert.equal((await second.json()).choices[0].message.content,'DONE');
  const third = await client.send('gemini-neon',[...history,{role:'assistant',content:'DONE'},user]);
  assert.equal(third.status,200);
  assert.deepEqual(client.requests.map(r=>r.modeCategory),[8,8,3]);
  assert.ok(client.requests[1].continuation);
  assert.equal(client.requests[2].continuation,undefined);
});
test('wrong resolved mode or wrong attribution never leaks a Carbon/Neon cross-model answer',async()=>{
  for (const [ask,mode,label] of [['gemini-carbon',3,'Carbon'],['gemini-carbon',8,'Neon'],['gemini-neon',8,'Carbon']]) {
    const client=mock('ultra',()=>({mode,label,text:'UNVERIFIED_OUTPUT'}));
    const res=await client.send(ask,[user],true);
    assert.ok(res.status>=400);
    const json=await res.json();
    assert.equal(json.error.code,'MODEL_DOWNGRADE_REJECTED');
    assert.ok(!JSON.stringify(json).includes('UNVERIFIED_OUTPUT'));
    assert.equal(client.requests.length,1);
  }
});
test('confirmed ineligible tiers cannot request Carbon via Auto; eligible catalog size and native-search restriction stay honest',async()=>{
  for (const tier of ['free','plus']) {
    const client=mock(tier,()=>assert.fail('ineligible request reached upstream'));
    for (const model of ['gemini-neon','gemini-carbon']) {
      assert.ok(!filterOpenCodeModels(OPENCODE_MODELS,tier)[model]);
      assert.equal((await client.send(model)).status,412);
    }
    assert.equal(client.requests.length,0);
  }
  assert.equal(filterOpenCodeModels(OPENCODE_MODELS,'ultra')['gemini-carbon'].limit.context,256000);
  assert.throws(()=>normalizeChatRequest({model:'gemini-carbon',messages:[user],native_search:true}), error=>error.code==='UNSUPPORTED_NATIVE_SEARCH_MODE');
});

test('ordinary requests do not release a tool if the right model appears only in a conflicting attribution',async()=>{
  const tool='```tool_call\n{"name":"lookup","arguments":{}}\n```';
  for (const [ask,mode,label] of [['gemini-neon',3,'Carbon instead of Neon'],['gemini-carbon',8,'Neon rather than Carbon']]) {
    for (const stream of [false,true]) {
      const client=mock('ultra',()=>({mode,label,text:tool}));
      const response=await client.send(ask,[user],stream);
      assert.equal(response.status,412);
      const error=await response.json();
      assert.equal(error.error.code,'MODEL_DOWNGRADE_REJECTED');
      assert.ok(!JSON.stringify(error).includes('lookup'));
      assert.equal(client.requests.length,1);
    }
  }
});
