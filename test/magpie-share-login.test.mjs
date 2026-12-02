import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiAppOpenCodePlugin } from '../extensions/opencode/index.js';
import { varintField as v } from '../native-wire/protobuf.mjs';
import { renderPanel } from '../extensions/opencode/reuse-panel.mjs';

for (const remote of [false,true]) for (const authorized of [false,true]) {
  test(`login ${remote?'remote':'local'} only submits terms under explicit choice ${authorized}`,async()=>{
    const submitted=[];
    let option=authorized;
    const plugin=createGeminiAppOpenCodePlugin({
      env:{}, startLoopbackLogin:async()=>({authorizationUrl:'http://localhost/synthetic',done:Promise.resolve({refreshToken:'fake'}),completeCallbackUrl:async()=>{},close(){}}),
      refreshNativeCredential:async()=>({accessToken:'selected',refreshToken:'fake',expiresInSeconds:3600}),
      acceptGoogleMainTerms:async t=>{submitted.push(t);throw new Error('TOS_TIMEOUT');},
      fetchGoogleSubscription:async()=>({payload:v(21,3)}),identifyGoogleAccount:async()=>({email:'fixture@example.invalid'}),
    });
    const {auth}=await plugin({magpie:{option:(_,key)=>key==='terms-on-login'&&option}});
    assert.deepEqual(submitted,[]);
    const flow=await auth.methods[Number(remote)].authorize();
    assert.equal(flow.instructions.includes('will submit acceptance'),authorized);
    option=!option;
    const completion=flow.callback('http://localhost/?code=synthetic');
    if (authorized) await assert.rejects(completion,/TOS_TIMEOUT/);
    else assert.equal((await completion).type,'success');
    assert.deepEqual(submitted,authorized?['selected']:[]);
  });
}
test('panel counts actual native terminal lines with document and raw size suffixes',()=>{
  const log='[gemini-app/temporary] full grpc_request_bytes=12 parent_available=true reason=no_parent outcome=wire_end session_tag=aaaaaaaaaaaa raw_grpc_bytes=14 doc_uploaded_bytes=100 doc_reused_bytes=0';
  assert.match(renderPanel(log),/1 \/ 1（100\.0%）/);
});
