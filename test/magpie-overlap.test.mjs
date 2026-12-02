import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as field, varintField as uint } from '../native-wire/protobuf.mjs';

const root='11111111-1111-4000-8000-111111111111';
const headers={'x-magpie-session':root,'x-magpie-caller-agent':'codex'};
const prefix=[{role:'system',content:'Policy: '+ 'Preserve this entire synthetic policy line.\n'.repeat(1750)},
  {role:'user',content:'RECORD_START\n'+'old synthetic record\n'.repeat(3200)+'RECORD_END'},
  {role:'assistant',content:'old record received'},{role:'user',content:'seed message'}];
const handle=i=>field(1,Buffer.from(`synthetic-branch-${i}`));
function answer(text){
  return field(1003,field(1,Buffer.concat([field(1,Buffer.concat([field(1,Buffer.from('response')),field(2,field(1,Buffer.from(text)))])),
    uint(9,1),field(30,Buffer.from('Used 4 Neon High model')),uint(41,3),uint(42,2)])));
}
for(const grant of [false,true]){
  test(`overlap: isolated caller history with one text copy, reference grant=${grant}, primary parent stays private`,async()=>{
    let uploads=0;const turns=[];
    const held=Promise.withResolvers(), release=Promise.withResolvers(), replies=['seed','main branch','other branch','third branch','done'];
    const fetch=createOpenCodeFetch({resolveAccessToken:async()=>({accessToken:'dummy',accountEpoch:1,subscriptionTier:'pro'}),
      useContextReferences:()=>grant,
      uploadImages:async(_token,images)=>images.map(i=>({mimeType:i.mimeType,blobId:'synthetic-'+(++uploads)})),
      openTurn:(_token,opts)=>{
        const i=turns.push(opts)-1;
        return {cancel(){},events:(async function*(){
          if(i===1){held.resolve();await release.promise;}
          yield {type:'frame',bytes:field(1014,field(1,handle(i)))};
          yield {type:'frame',bytes:answer(replies[i])};yield {type:'end',httpStatus:200,grpcStatus:0};
        })()};
      },
    });
    async function ask(messages){
      const res=await fetch(VIRTUAL_BASE_URL+'/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'gemini-neon',messages})});
      const j=await res.json();assert.equal(res.status,200,JSON.stringify(j));return j.choices[0].message;
    }
    const seed=await ask(prefix), initialUploads=uploads;
    const branch=tag=>[...prefix,seed,{role:'user',content:tag}];
    const main=ask(branch('PRIMARY'));
    await held.promise;
    try {
      for(const [i,tag] of [[2,'SECONDARY'],[3,'TERTIARY']]){
        await ask(branch(tag));
        assert.equal(turns[i].continuation,undefined,'never borrow the primary handle');
        assert.equal(turns[i].singleText,true,'one complete copy even during overlap');
        assert.equal(turns[i].compressRequest,true);
        assert.match(turns[i].messages[0].content,new RegExp(tag));
        assert.ok(!turns[i].messages[0].content.includes('PRIMARY'));
        if(grant){
          assert.ok(initialUploads>0);assert.deepEqual(turns[i].images,turns[0].images);
          assert.ok(!turns[i].messages[0].content.includes('Policy: '));
        }else{
          assert.deepEqual(turns[i].images,[]);assert.ok(turns[i].messages[0].content.includes(prefix[0].content));
          assert.ok(turns[i].messages[0].content.includes(prefix[1].content));
        }
        assert.equal(uploads,initialUploads);
      }
    }finally{release.resolve();await main;}
    assert.deepEqual(turns[1].continuation,handle(0));
    await ask([...branch('PRIMARY'),await main,{role:'user',content:'NEXT'}]);
    assert.deepEqual(turns[4].continuation,handle(1),'overlaps did not replace the primary checkpoint');
  });
}
