import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChatRequest,CANONICAL_BUILT } from '../src/openai-contract.mjs';
import { contextReferences } from '../src/gateway/context-references.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as f,varintField as v } from '../native-wire/protobuf.mjs';
import { renderPanel } from '../extensions/opencode/reuse-panel.mjs';
const policy='Private policy: '+ 'must preserve original system message. '.repeat(1500);
const history=[{role:'system',content:policy},{role:'user',content:'OLD_HEAD '+'闭环记录 A/B/C.\n'.repeat(5000)+' OLD_TAIL'},{role:'assistant',content:'OK'},{role:'user',content:'NEW_RECEIPT'}];
const hdr={'x-magpie-caller-agent':'codex','x-magpie-session':'00000000-0000-4000-a000-000000000001'};
test('reference chunks preserve policy separately and whole chronological records as the transcript grows',()=>{
  const normalize=messages=>normalizeChatRequest({model:'gemini-neon',messages})[CANONICAL_BUILT];
  const first=contextReferences(normalize(history));const next=contextReferences(normalize([...history,{role:'assistant',content:'REPLY'},{role:'user',content:'NEXT'}]));
  assert.deepEqual(first.documents,next.documents);assert.ok(first.documents[0].data.toString().includes(policy));
  const old=first.documents[1].data.toString();assert.ok(old.includes(history[1].content));assert.ok(!first.query.includes('OLD_HEAD')&&!first.query.includes(policy));
  assert.match(next.query,/\[Assistant\]\nOK[\s\S]*NEW_RECEIPT[\s\S]*REPLY[\s\S]*NEXT/);
});
test('option off makes no document upload; opt-in reuses immutable bytes even with no parent, split by thread and credential epoch',async()=>{
  let allow=false,epoch=1,pushed=0;const requests=[];
  const fetcher=createOpenCodeFetch({useContextReferences:()=>allow,resolveAccessToken:async()=>({accountEpoch:epoch,subscriptionTier:'pro',accessToken:'fixture'}),
    uploadImages:async(_token,docs)=>docs.map(d=>({mimeType:d.mimeType,blobId:'fixture-'+(++pushed)})),
    openTurn:(_t,o)=>{requests.push(o);return {cancel(){},events:(async function*(){
      yield {type:'frame',bytes:f(1003,f(1,Buffer.concat([f(1,Buffer.concat([f(1,Buffer.from('r')),f(2,f(1,Buffer.from('OK')))])),v(9,1),f(30,Buffer.from('Used 4 Neon High model')),v(41,3),v(42,2)])))};
      yield {type:'end',httpStatus:200,grpcStatus:0};})()};}});
  const ask=async(messages,headers=hdr)=>{const r=await fetcher(VIRTUAL_BASE_URL+'/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'gemini-neon',messages})});assert.equal(r.status,200,await r.text());};
  await ask(history);assert.equal(pushed,0);assert.ok(requests[0].messages[0].content.includes(policy));
  allow=true;await ask(history);assert.equal(pushed,2);
  const more=[...history,{role:'assistant',content:'OK'},{role:'user',content:'NEXT'}];
  await ask(more);assert.equal(pushed,2);assert.deepEqual(requests[2].images,requests[1].images);assert.equal(requests[2].continuation,undefined);assert.ok(!requests[2].messages[0].content.includes('OLD_HEAD'));
  await ask(more,{...hdr,'x-magpie-session':'00000000-0000-4000-a000-000000000002'});assert.equal(pushed,4);
  epoch++;await ask(more);assert.equal(pushed,6);
  allow=false;await ask(more);assert.equal(pushed,6);assert.deepEqual(requests.at(-1).images,[]);
});
test('report distinguishes immutable attachment bytes from native continuation and vendor caching',()=>{
  const row='[gemini-app/temporary] full grpc_request_bytes=300 parent_available=pending reason=no_parent outcome=attempt session_tag=0123456789ab raw_grpc_bytes=300 doc_uploaded_bytes=250 doc_reused_bytes=750';
  const html=renderPanel(row);assert.match(html,/本地续接尝试率 0.0%/);assert.match(html,/原文附件复用率 75.0%/);assert.match(html,/未报告服务端/);
});
