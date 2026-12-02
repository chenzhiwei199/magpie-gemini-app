import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { parse } from '../native-wire/protobuf.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';

test('large eligible frames are losslessly compressed; a short delta and other callers retain the original encoding', () => {
  for (const [compressRequest,n,compressed] of [[true,2000,true],[false,2000,false],[true,1,false]]) {
    const text='A synthetic historical result, including its original call ID and UTF-8 回执.\n'.repeat(n);
    let wire,headers;
    const turn=openDirectTurn('fixture',{compressRequest,messages:[{role:'user',content:text}]},{
      connect:()=>Object.assign(new EventEmitter(),{request(h){headers=h;return Object.assign(new EventEmitter(),{end(buf){wire=buf}})}})});
    try {
      assert.equal(headers['grpc-encoding'],compressed?'gzip':undefined);
      assert.equal(headers['grpc-accept-encoding'],undefined);
      const frames=[],flags=[]; let i=0,raw=0;
      while(i<wire.length){const flag=wire[i],len=wire.readUInt32BE(i+1);
        const bytes=wire.subarray(i+5,i+5+len), decoded=flag?gunzipSync(bytes):bytes;
        frames.push(decoded);flags.push(flag);raw+=decoded.length+5;i+=len+5;}
      assert.equal(i,wire.length);
      assert.deepEqual(flags,compressed?[1,1,0]:[0,0,0]);
      const field=(b,i)=>parse(b).find(v=>v.number===i).payload;
      assert.equal(field(field(frames[1],1007),1).toString(),text);
      assert.ok(frames[0].includes(Buffer.from(text)));
      assert.equal(turn.getSafeStatus().rawRequestBytes,raw);
      assert.equal(turn.getSafeStatus().requestBytes,wire.length);
      if(compressed)assert.ok(wire.length<raw/5);
    } finally {turn.cancel();}
  }
});

test('one-copy Codex input retains full UTF-8 text, call IDs and image references in the correct frames',()=>{
  const text='原文测试📘\n[Caller tool result] {"tool_call_id":"call_甲","content":"failed: 3"} '.repeat(2200);
  const image={mimeType:'image/png',blobId:'test-image-reference'};
  let wire;
  const turn=openDirectTurn('fixture',{singleText:true,compressRequest:true,messages:[{role:'user',content:text}],images:[image]},{
    connect:()=>Object.assign(new EventEmitter(),{request(){return Object.assign(new EventEmitter(),{end(buf){wire=buf;}});}})});
  try {
    const frames=[];for(let i=0;i<wire.length;){const n=wire.readUInt32BE(i+1), b=wire.subarray(i+5,i+5+n);frames.push(wire[i]?gunzipSync(b):b);i+=5+n;}
    const field=(b,n)=>parse(b).find(x=>x.number===n).payload;
    const initial=field(frames[0],1000), query=field(field(field(initial,1001),1),1);
    assert.equal(field(query,1).length,0);assert.ok(field(query,3).includes(Buffer.from(image.blobId)));
    assert.equal(field(field(frames[1],1007),1).toString('utf8'),text);
    assert.equal(field(field(frames[2],1007),2).length,0);assert.equal(frames.length,3);
  } finally {turn.cancel();}
});
