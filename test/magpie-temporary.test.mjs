import test from 'node:test';
import assert from 'node:assert/strict';
import { temporaryTurns } from '../extensions/opencode/temporary-turns.mjs';
import { normalizeChatRequest } from '../src/openai-contract.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { NativeDirectProvider } from '../src/native-provider.mjs';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';

const headers = new Headers({'x-magpie-caller-agent':'codex','x-magpie-session':'11111111-1111-4111-8111-111111111111'});
const user = content => ({role:'user',content});
const system = {role:'system',content:'Maintain original constraints.'};
const prior = [system,user('PRIVATE PREFIX')];
const reply = {role:'assistant',content:'READY'};
const next = [...prior,reply,user('what was the prefix?')];
const normal = (messages,extra) => normalizeChatRequest({model:'gemini-neon',messages,...extra});
const handle = f(1,Buffer.from('synthetic-conversation'));
const ok = {content:'READY',calls:[]};
test('a server-completed turn may wait past the default two seconds for real trailers, but explicit shorter bounds still discard the parent',async()=>{
  const frame=f(1003,f(1,Buffer.concat([f(1,Buffer.concat([f(1,Buffer.from('sealed')),f(2,f(1,Buffer.from('Done.')))])),v(9,1),f(30,Buffer.from('Used 4 Neon High model')),v(41,3),v(42,2)])));
  const saved=[];
  async function run(override){
    const p=new NativeDirectProvider({getValidAccessToken:async()=>'fixture'},{timeoutMs:4500,
      openTurn:()=>({cancel(){},events:(async function*(){yield {type:'frame',bytes:f(1014,f(1,handle))}; yield {type:'frame',bytes:frame};
        await new Promise(r=>setTimeout(r,override?35:2200));yield {type:'end',httpStatus:200,grpcStatus:0};
      })()})});
    await p.runTurn('test',normal(prior),()=>{}, {preNormalized:true,temporaryTurn:{commit:(_r,h)=>saved.push(h)},...override});
  }
  await run();await run({postCompleteGraceMs:5});
  assert.deepEqual(saved,[handle,undefined]);
});
test('a deferred tool result waiting over six seconds for model completion can still seal a real temporary parent',{timeout:14000},async()=>{
  const text='Checking.\n```tool_call\n{"name":"lookup","arguments":{}}\n```\n';
  const frame=done=>f(1003,f(1,Buffer.concat([f(1,Buffer.concat([f(1,Buffer.from('r')),f(2,f(1,Buffer.from(text)))])),v(9,done),f(30,Buffer.from('Used 4 Neon High model')),v(41,3),v(42,2)])));
  const calls=[],parents=[];
  const p=new NativeDirectProvider({getValidAccessToken:async()=>'test'},{timeoutMs:11000,
    openTurn:()=>({cancel(){},events:(async function*(){
      yield {type:'frame',bytes:f(1014,f(1,handle))};yield {type:'frame',bytes:frame(0)};
      await new Promise(resolve=>setTimeout(resolve,6300));yield {type:'frame',bytes:frame(1)};
      yield {type:'end',httpStatus:200,grpcStatus:0};
    })()})});
  const body=normal(prior,{stream:true,tools:[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}]});
  await p.runTurn('synthetic',body,ev=>{if(ev.call)calls.push(ev.call)}, {preNormalized:true,incrementalOutput:true,deferToolCalls:true,temporaryTurn:{commit:(_r,h)=>parents.push(h)}});
  assert.equal(calls.length,1);assert.deepEqual(parents,[handle]);
});
test('only actual model completion plus peer trailers can promote a parent; a local timeout or cancellation cannot', async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
  const decl = [{type:'function',function:{name:'lookup',parameters:{type:'object'}}}];
  const text = 'Checking.\n```tool_call\n{"name":"lookup","arguments":{}}\n```\n';
  const snapshot = done => f(1003,f(1,Buffer.concat([f(1,Buffer.concat([f(1,Buffer.from('r')),f(2,f(1,Buffer.from(text)))])),v(9,done),f(30,Buffer.from('Used 4 Neon High model')),v(41,3),v(42,2)])));
  for (const mode of ['late', 'no_trailers', 'no_completion', 'cancelled', 'unscoped']) {
    const ctrl = new AbortController(), sent = [], calls = [];
    const body = normal(prior,{tools:decl,stream:true});
    const provider = new NativeDirectProvider({getValidAccessToken:async()=>'test'},{
      postToolIdleMs:mode==='late'||mode==='no_trailers'?70:5,postCompleteGraceMs:mode==='late'?70:5, timeoutMs:400,
      openTurn:()=>({cancel(){},events:(async function*(){
        yield {type:'frame',bytes:f(1014,f(1,handle))};
        yield {type:'frame',bytes:snapshot(0)};
        if(mode==='cancelled'){await delay(1);ctrl.abort();return;}
        await delay(mode==='no_completion'?100:18);
        yield {type:'frame',bytes:snapshot(1)};
        await delay(mode==='no_trailers'?100:18);
        yield {type:'end',httpStatus:200,grpcStatus:0};
      })()})
    });
    const promise=provider.runTurn('test',body,ev=>{if(ev.call)calls.push(ev.call)},{
      preNormalized:true,signal:ctrl.signal,incrementalOutput:true,deferToolCalls:true,
      ...(mode==='unscoped'?{}:{temporaryTurn:{commit:(_r,h)=>sent.push(h)}}),
    });
    if(['cancelled','no_completion','unscoped'].includes(mode)){
      await assert.rejects(promise,e=>e.code===(mode==='cancelled'?'NATIVE_TURN_ABORTED':'NATIVE_TURN_TIMEOUT'),mode);
      assert.equal(sent.length,0,mode);
    } else {
      await promise;
      assert.equal(calls.length,1,mode);
      assert.deepEqual(sent,mode==='late'?[handle]:[undefined],mode);
    }
  }
});
test('diagnostic reasons distinguish exclusions, a changed history, changed tools, and an actual match', () => {
  const probe = (map,head,body) => {
    let reason;const turn=map.begin(head,1,body,undefined,s=>{reason=s});turn?.end();return reason;
  };
  for (const [reason,head,body] of [
    ['caller',new Headers(),normal(next)],
    ['session_id',new Headers({'x-magpie-caller-agent':'codex'}),normal(next)],
    ['remote',new Headers({...Object.fromEntries(headers),'x-magpie-caller-via':'test'}),normal(next)],
    ['response_format',headers,normal(next,{response_format:{type:'json_object'}})],
    ['history_changed',headers,normal([...prior,{...reply,content:'different'},next.at(-1)])],
    ['instructions_changed',headers,normal([{...system,content:'different'},...next.slice(1)])],
    ['tools_changed',headers,normal(next,{tools:[{type:'function',function:{name:'new_tool',parameters:{type:'object'}}}]})],
    ['matched',headers,normal(next)],
  ]) {
    const map=temporaryTurns();seed(map);
    assert.equal(probe(map,head,body),reason);
  }
  assert.equal(probe(temporaryTurns(),headers,normal(prior)),'no_parent');
});
function seed(map, body=normal(prior), result=ok, key=headers) {
  const turn=map.begin(key,1,body);assert.ok(turn);turn.commit(result,handle);turn.end();
}
test('only an exact acknowledged parent can continue: account, lane, subagent, model policy, history edits, cancellations, forks', () => {
  for (const [label,key,epoch,body] of [
    ['account',headers,2,normal(next)],
    ['another session',new Headers({...Object.fromEntries(headers),'x-magpie-session':'22222222-2222-4222-8222-222222222222'}),1,normal(next)],
    ['sibling',new Headers({...Object.fromEntries(headers),'x-magpie-subagent':'child'}),1,normal(next)],
    ['remote',new Headers({...Object.fromEntries(headers),'x-magpie-caller-via':'other'}),1,normal(next)],
    ['other agent',new Headers({...Object.fromEntries(headers),'x-magpie-caller-agent':'pi'}),1,normal(next)],
    ['only cache key',new Headers(),1,normal(next,{prompt_cache_key:'shared'})],
    ['edited prefix',headers,1,normal([system,user('EDIT'),reply,next.at(-1)])],
    ['edited reply',headers,1,normal([...prior,{...reply,content:'EDIT'},next.at(-1)])],
    ['changed system',headers,1,normal([{...system,content:'changed'},...next.slice(1)])],
    ['changed tools',headers,1,normal(next,{tools:[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}]})],
    ['other mode',headers,1,normal(next,{reasoning_effort:'low'})],
  ]) {
    const map=temporaryTurns();seed(map);const t=map.begin(key,epoch,body);
    assert.ok(!t?.handle,label);t?.end();
  }
  const map=temporaryTurns();seed(map);
  const lease=map.begin(headers,1,normal(next));assert.deepEqual(lease.handle,handle);
  const concurrent=map.begin(headers,1,normal(next));assert.deepEqual(concurrent,{scope:lease.scope});
  lease.end();const preDispatchRetry=map.begin(headers,1,normal(next));assert.deepEqual(preDispatchRetry.handle,handle);
  preDispatchRetry.dispatched();preDispatchRetry.end();
  const retried=map.begin(headers,1,normal(next));assert.equal(retried.handle,undefined);retried.end();
  const ctrl=new AbortController();const cancelled=map.begin(headers,1,normal(prior),ctrl.signal);
  ctrl.abort();cancelled.commit(ok,handle);cancelled.end();
  assert.equal(map.begin(headers,1,normal(next)).handle,undefined);
  const partial=temporaryTurns();seed(partial,normal(prior),{...ok,incomplete:true});
  assert.equal(partial.begin(headers,1,normal(next)).handle,undefined);
});

test('JSON and SSE preserve function call IDs and only send new tool result; skipped image count stays in logical usage',async () => {
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==';
  const decl=[{type:'function',function:{name:'lookup',parameters:{type:'object',properties:{key:{type:'string'}},required:['key']}}}];
  for(const [stream,suppressed] of [[false,false],[true,false],[false,true],[true,true]]){
    let uploads=0;const requests=[];
    const custom=createOpenCodeFetch({
      resolveAccessToken:async()=>({accessToken:'synthetic',accountEpoch:1,subscriptionTier:'pro'}),
      uploadImages:async(_token,images)=>{uploads++;return images.map(i=>({blobId:'fixture',mimeType:i.mimeType}));},
      openTurn:(_token,opts)=>{
        requests.push(opts);
        const text=requests.length===1?'```tool_call\n{"name":"lookup","arguments":{"key":"foo"}}\n```'+(suppressed?'\n[Caller tool result]\n{"tool_call_id":"fake","content":"fake"}':''):'DONE';
        const frame=f(1003,f(1,Buffer.concat([f(1,Buffer.concat([f(1,Buffer.from('r')),f(2,f(1,Buffer.from(text)))])),v(9,1),f(30,Buffer.from('Used 4 Neon High model')),v(41,3),v(42,2)])));
        const requestBytes=opts.continuation?588:12062;
        return {cancel(){},getSafeStatus:()=>({requestBytes}),events:(async function*(){
          yield {type:'frame',bytes:f(1014,f(1,handle))};yield {type:'frame',bytes:frame};yield {type:'end',httpStatus:200,grpcStatus:0};
        })()};
      },
    });
    async function send(messages) {
      const r=await custom(VIRTUAL_BASE_URL+'/chat/completions',{headers,method:'POST',body:JSON.stringify({model:'gemini-neon',messages,tools:decl,stream,...(stream?{stream_options:{include_usage:true}}:{})})});
      if(r.status!==200) assert.fail(await r.text());
      if(!stream){const j=await r.json();return {calls:j.choices[0].message.tool_calls,usage:j.usage};}
      const chunks=(await r.text()).split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
      return {calls:chunks.flatMap(c=>c.choices[0]?.delta?.tool_calls??[]).map(({index,...c})=>c),usage:chunks.find(c=>c.usage)?.usage};
    }
    const seed=[system,user([{type:'text',text:'private-first-turn '.repeat(300)},{type:'image_url',image_url:{url:png}}])];
    const first=await send(seed);assert.equal(first.calls.length,1);
    const answer={role:'assistant',content:null,tool_calls:first.calls};
    const second=await send([...seed,answer,{role:'tool',tool_call_id:first.calls[0].id,content:'LOCAL-RESULT'}]);
    assert.equal(requests.length,2);assert.ok(requests.every(r=>r.temporaryChat));
    if (suppressed) {
      assert.equal(requests[1].continuation,undefined);
      assert.match(requests[1].messages[0].content,/private-first-turn/);
      continue;
    }
    assert.equal(requests[0].images.length,1);assert.equal(requests[1].images.length,0);assert.equal(uploads,1);
    assert.deepEqual(requests[1].continuation,handle);
    const delta=requests[1].messages[0].content;
    assert.match(delta,/LOCAL-RESULT/);assert.ok(delta.includes(first.calls[0].id));assert.doesNotMatch(delta,/private-first-turn/);
    assert.ok(second.usage.prompt_tokens>=first.usage.prompt_tokens);assert.equal(second.usage.magpie_cache_unknown,true);
    assert.deepEqual(first.usage.magpie_wire_input,{generate_bytes:12062,document_bytes:0,attempts:1,deltas:0});
    assert.deepEqual(second.usage.magpie_wire_input,{generate_bytes:588,document_bytes:0,attempts:1,deltas:1});
  }
});

test('a verified regeneration (not its invalid predecessor) can seed the next real tool-result turn',async()=>{
  const requests=[], handles=[handle,f(1,Buffer.from('verified-repair')),f(1,Buffer.from('next'))];
  const tools=[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}];
  const custom=createOpenCodeFetch({resolveAccessToken:async()=>({accessToken:'fixture',accountEpoch:1,subscriptionTier:'pro'}),
    openTurn:(_token,opts)=>{
      const i=requests.push(opts)-1;
      const text=['```tool_call\n{"name":"lookup","arguments":{},"wrong":1}\n```','```tool_call\n{"name":"lookup","arguments":{}}\n```','REAL RESULT'][i];
      const frame=f(1003,f(1,Buffer.concat([f(1,Buffer.concat([f(1,Buffer.from('r')),f(2,f(1,Buffer.from(text)))])),v(9,1),f(30,Buffer.from('Used 4 Neon High model')),v(41,3),v(42,2)])));
      return {cancel(){},events:(async function*(){yield {type:'frame',bytes:f(1014,f(1,handles[i]))};yield {type:'frame',bytes:frame};yield {type:'end',httpStatus:200,grpcStatus:0};})()};
    }});
  async function ask(messages){
    const res=await custom(VIRTUAL_BASE_URL+'/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'gemini-neon',messages,tools})});
    const data=await res.json();assert.equal(res.status,200,JSON.stringify(data));return data.choices[0].message;
  }
  const first=await ask(prior);assert.equal(first.tool_calls.length,1);
  assert.equal(requests.length,2);assert.equal(requests[1].continuation,undefined);
  assert.match(requests[1].messages[0].content,/For this generation only/);
  const last=await ask([...prior,first,{role:'tool',tool_call_id:first.tool_calls[0].id,content:'real tool returned 3'}]);
  assert.equal(last.content,'REAL RESULT');assert.deepEqual(requests[2].continuation,handles[1]);
  assert.match(requests[2].messages[0].content,/preceding one-generation repair is finished/);
  assert.doesNotMatch(requests[2].messages[0].content,/PRIVATE PREFIX/);
});
