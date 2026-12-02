import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as field, varintField as uint } from '../native-wire/protobuf.mjs';

const snapshot=(text,done=false)=>({type:'frame',bytes:field(1003,field(1,Buffer.concat([
  field(1,Buffer.concat([field(1,Buffer.from('r')),field(2,field(1,Buffer.from(text)))])),
  uint(9,Number(done)),field(30,Buffer.from('Used 4 Neon High model')),uint(41,3),uint(42,2),
])))});
const tool={type:'function',function:{name:'write_section',parameters:{type:'object',properties:{text:{type:'string'}},required:['text']}}};
const prefix='```tool_call\n{"name":"write_section","arguments":{"text":"';
const large='合成输出'.repeat(4800);
const payload={model:'gemini-neon',stream:true,messages:[{role:'user',content:'synthetic'}],tools:[tool]};
const end={type:'end',httpStatus:200,grpcStatus:0};
function launch(events,opts={}){
  const fetch=createOpenCodeFetch({resolveAccessToken:async()=>'fixture',openTurn:()=>({events:events(),cancel(){}}),keepaliveMs:35,...opts});
  return fetch(VIRTUAL_BASE_URL+'/chat/completions',{method:'POST',body:JSON.stringify(payload)});
}
test('progressing, held large tool call opens SSE before execution and completes exactly once after the idle budget',async()=>{
  let release;const gate=new Promise(r=>{release=r});
  const request=launch(async function*(){
    yield snapshot(prefix);await gate;
    for(let n=1;n<=8;n++){await wait(40);yield snapshot(prefix+large.slice(0,n*large.length/8));}
    yield snapshot(prefix+large+'"}}\n```',true);yield end;
  },{timeoutMs:1300,progressTimeoutMs:240});
  const timer=setTimeout(()=>release(),750);
  try{
    const res=await request;assert.equal(res.status,200);
    const reader=res.body.getReader(), decode=b=>new TextDecoder().decode(b);
    const initial=decode((await reader.read()).value);
    assert.match(initial,/"role":"assistant"/);assert.doesNotMatch(initial,/write_section|tool_calls|合成/);
    const beat=decode((await reader.read()).value);assert.match(beat,/: keepalive/);assert.doesNotMatch(beat,/write_section|合成/);
    release();let rest='';for(;;){const {done,value}=await reader.read();if(done)break;rest+=decode(value);}
    const chunks=rest.split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
    const calls=chunks.flatMap(c=>c.choices?.[0]?.delta?.tool_calls??[]);
    assert.equal(calls.length,1);assert.equal(JSON.parse(calls[0].function.arguments).text,large);
    assert.equal(chunks.at(-1).choices[0].finish_reason,'tool_calls');
  }finally{release();clearTimeout(timer);}
});
test('identical snapshots do not renew the progress clock or expose unfinished arguments',async()=>{
  const res=await launch(async function*(){for(let i=0;i<18;i++){yield snapshot(prefix+'draft');await wait(34);}yield snapshot(prefix+'draft"}}\n```',true);yield end;},{timeoutMs:1600,progressTimeoutMs:175});
  assert.equal(res.status,200);const chunks=await res.text();assert.match(chunks,/NATIVE_TURN_TIMEOUT/);assert.doesNotMatch(chunks,/"tool_calls":\[|draft/);
});
test('quota downgrade before verified model output remains an HTTP 429, with a quota-specific message',async()=>{
  const res=await launch(async function*(){yield {type:'headers',httpStatus:200};yield {type:'frame',bytes:field(1003,field(1,Buffer.concat([uint(11,1),uint(31,8),uint(41,1),field(30,Buffer.from('other model'))])))};yield end;});
  assert.equal(res.status,429);const r=await res.json();assert.equal(r.error.code,'NATIVE_QUOTA_INSUFFICIENT');assert.match(r.error.message,/quota/i);
});

test('absolute cap still stops growing output; no tool execution on a total deadline alone',async()=>{
  const res=await launch(async function*(){
    const completeFence=prefix+'switchable draft"}}\n```\n';
    for(let i=0;i<18;i++){yield snapshot(completeFence+'trailing text'.repeat(i));await wait(35);}
    yield snapshot(completeFence,true);yield end;
  },{timeoutMs:320,progressTimeoutMs:150});
  const chunks=await res.text();
  assert.match(chunks,/NATIVE_TURN_TIMEOUT/);assert.doesNotMatch(chunks,/"tool_calls":\[|switchable draft/);
});
