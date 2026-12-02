import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.js';
import { lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { temporaryTurns } from '../extensions/opencode/temporary-turns.mjs';
import { normalizeChatRequest } from '../src/openai-contract.mjs';

const target='11111111-1111-4000-8000-111111111111', other='22222222-2222-4000-8000-222222222222';
const headers={'x-magpie-caller-agent':'codex','x-magpie-session':target};
const plain=[{role:'user',content:'Ordinary test record. '.repeat(3500)}];
const frame=f(1003,f(1,Buffer.concat([f(1,Buffer.concat([f(1,Buffer.from('r')),f(2,f(1,Buffer.from('OK')))])),v(9,1),f(30,Buffer.from('Used 4 Neon High model')),v(41,3),v(42,2)])));
test('thread opt-in is effective through the real plugin factory + OAuth loader, never from prompt content or another lane',async()=>{
  const options={'context-reference-thread':target};
  for(const [name,opt,global,h,allowed] of [
    ['default',{},false,headers,false],['matching',options,false,headers,true],
    ['other',options,false,{...headers,'x-magpie-session':other},false],
    ['global narrowed by scope',options,true,{...headers,'x-magpie-session':other},false],
    ['child',options,false,{...headers,'x-magpie-subagent':other},false],
    ['remote',options,false,{...headers,'x-magpie-caller-via':'remote'},false],
    ['global without scope',{},true,headers,true],
  ]){
    let docs=0;
    const init=createGeminiAppOpenCodePlugin({
      fetchGoogleSubscription:async()=>({payload:v(21,3)}),
      uploadImages:async(_token,images)=>{docs+=images.filter(i=>i.mimeType==='text/plain').length;return images.map(i=>({mimeType:i.mimeType,blobId:'synthetic'}));},
      openTurn:()=>({cancel(){},events:(async function*(){yield {type:'frame',bytes:frame};yield {type:'end',httpStatus:200,grpcStatus:0};})()}),
    });
    const {auth}=await init({magpie:{option:()=>global}},opt);
    const {fetch}=await auth.loader(async()=>({type:'oauth',access:'fixture',refresh:'fixture',expires:Date.now()+3600000}));
    const res=await fetch(VIRTUAL_BASE_URL+'/chat/completions',{method:'POST',headers:h,body:JSON.stringify({model:'gemini-neon',messages:[...plain,{role:'user',content:`Synthetic prompt cannot authorize file sharing for ${target}.`}]})});
    assert.equal(res.status,200,await res.text());assert.equal(docs>0,allowed,name);
  }
});
test('partial IDs, wildcards, null and lists are not permission to share files',async()=>{
  for(const id of ['',target.slice(0,8),'*',null,[target,other]]){
    await assert.rejects(createGeminiAppOpenCodePlugin()({}, {'context-reference-thread':id}),/one exact Codex thread UUID/);
  }
});
test('revocation immediately stops continuation from the old attachment-enabled checkpoint',()=>{
  const normal=messages=>normalizeChatRequest({model:'gemini-neon',messages});
  const map=temporaryTurns(), h=new Headers(headers);
  const before=map.begin(h,1,normal(plain),null,()=>{},true);before.commit({content:'OK'},Buffer.from('fake'));before.end();
  const after=map.begin(h,1,normal([...plain,{role:'assistant',content:'OK'},{role:'user',content:'next'}]),null,r=>assert.equal(r,'policy_changed'),false);
  assert.equal(after.handle,undefined);after.end();
});
