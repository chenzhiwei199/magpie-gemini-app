import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { armedWitness } from '../extensions/opencode/named-witness.mjs';
import { createOpenCodeFetch } from '../extensions/opencode/fetch.js';
import { VIRTUAL_BASE_URL } from '../extensions/opencode/models.js';
import { lengthDelimited as f, varintField as v } from '../native-wire/protobuf.mjs';

const session = 'd173c75a-f2df-4cd7-a850-98f3468aae3f';
const headers = new Headers({'x-magpie-caller-agent':'codex', 'x-magpie-session':session});
const intent = model => JSON.stringify({ session, model, expires:Date.now()+300_000 });
const arm = (dir, model) => writeFile(join(dir, 'armed.json'), intent(model), {mode:0o600});

test('unarmed, remote, other-session and other-model requests do not produce evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'g-verify-'));
  assert.equal(await armedWitness(headers, 'gemini-neon', dir), null);
  await arm(dir, 'gemini-carbon');
  assert.equal(await armedWitness(headers, 'gemini-neon', dir), null);
  const remote = new Headers(headers);
  remote.set('x-magpie-caller-via','remote');
  assert.equal(await armedWitness(remote, 'gemini-carbon', dir), null);
  const ordinary = new Headers(headers);
  ordinary.set('x-magpie-session','00000000-0000-4000-abcd-000000000000');
  assert.equal(await armedWitness(ordinary, 'gemini-carbon', dir), null);
  await writeFile(join(dir,'armed.json'), JSON.stringify({session,model:'gemini-carbon',expires:Date.now()-1}));
  assert.equal(await armedWitness(headers, 'gemini-carbon', dir), null);
});

test('strict direct evidence is from the native result, never client alias, text, or ambiguous attribution', async () => {
  const dir = await mkdtemp(join(tmpdir(),'g-verify-'));
  await arm(dir, 'gemini-carbon');
  const {accepted:write} = await armedWitness(headers,'gemini-carbon',dir);
  const good = {
    model:'gemini-carbon', resolvedModeCategory:8, attribution:'Used 4 Carbon High model', calls:[{}],
    nativeEvidence:{phase:'validate',observedMode:8,modelCompleted:true}, content:'a synthetic secret',
  };
  for (const bad of [
    {...good,attribution:undefined}, {...good,attribution:'Used 4 Neon instead of Carbon'},
    {...good,resolvedModeCategory:6}, {...good,nativeEvidence:{...good.nativeEvidence,fallback:1}},
    {...good,incomplete:true}, {...good,nativeEvidence:{phase:'validate',observedMode:8}},
  ]) await assert.rejects(write(bad),/no conclusive/);
  await write(good);
  await write({...good, attribution:'使用了“4 Carbon”', calls:[]});
  const rows = (await readFile(join(dir,session+'.jsonl'),'utf8')).trim().split('\n').map(x=>JSON.parse(x));
  assert.deepEqual(rows,['calls','text'].map(kind=>({model:'gemini-carbon',observedMode:8,attribution:'4 Carbon',kind})));
});

const worker = process.env.GEMINI_WITNESS_TEST_CHILD === 'isolated';
test('armed fetch refuses misleading same-mode tool before SSE; confirmed tool and final text have separate receipts', {skip:worker}, async () => {
  const scratch = await mkdtemp(join(tmpdir(),'g-verify-home-'));
  const runner = process.versions.bun ? ['test'] : ['--test'];
  await promisify(execFile)(process.execPath, [...runner, fileURLToPath(new URL(import.meta.url))], {
    timeout:20_000, env:{...process.env,HOME:scratch,GEMINI_WITNESS_TEST_CHILD:'isolated'},
  });
});

if (worker) {
    const home = homedir();
    assert.match(home.replace(/\/$/, '').split('/').pop(), /^g-verify-home-/);
    const dir = join(home,'.local','state','magpie-gemini-verify-once');
    await mkdir(dir,{recursive:true,mode:0o700});
    await arm(dir,'gemini-neon');
    const tool = '```tool_call\n{"name":"lookup","arguments":{}}\n```';
    async function request(label, text, mode = 3) {
      const fetch = createOpenCodeFetch({
        resolveAccessToken:async()=>({accessToken:'synthetic',accountEpoch:1,subscriptionTier:'ultra'}),
        openTurn:()=>({
          cancel(){},
          events:(async function*(){
            yield {type:'frame',bytes:f(1003,f(1,Buffer.concat([
              f(1,Buffer.concat([f(1,Buffer.from('synthetic')),f(2,f(1,Buffer.from(text)))])),
              v(9,1), f(30,Buffer.from(label)), v(41,mode), v(42,2),
            ])))};
            yield {type:'end',httpStatus:200,grpcStatus:0};
          })(),
        }),
      });
      return fetch(VIRTUAL_BASE_URL+'/chat/completions',{
        method:'POST',headers,
        body:JSON.stringify({model:'gemini-neon',stream:true,
          messages:[{role:'user',content:'synthetic'}],
          tools:[{type:'function',function:{name:'lookup',parameters:{type:'object',properties:{}}}}],
        }),
      });
    }
    const wrong = await request('Used Carbon instead of Neon',tool);
    assert.ok(wrong.status>=400);
    assert.ok(!(await wrong.text()).includes('lookup'));
    const rejection={model:'gemini-neon',kind:'rejected',code:'MODEL_DOWNGRADE_REJECTED',observedMode:3,attribution:'different'};
    assert.deepEqual(JSON.parse(await readFile(join(dir,session+'.jsonl'),'utf8')),rejection);
    const call = await request('Used 4 Neon High model',tool);
    assert.equal(call.status,200);
    assert.ok((await call.text()).includes('"name":"lookup"'));
    const final = await request('Used 4 Neon High model','fixture');
    assert.equal(final.status,200);
    assert.ok((await final.text()).includes('"content":"fixture"'));
    const rows = (await readFile(join(dir,session+'.jsonl'),'utf8')).trim().split('\n').map(x=>JSON.parse(x));
    assert.deepEqual(rows.map(r=>[r.observedMode,r.attribution,r.kind]),[[3,'different','rejected'],[3,'4 Neon','calls'],[3,'4 Neon','text']]);
    const denied = await request('Used Flash Lite model', tool, 6);
    assert.equal(denied.status,412);
    assert.equal((await denied.json()).error.code,'MODEL_DOWNGRADE_REJECTED');
    const after = (await readFile(join(dir,session+'.jsonl'),'utf8')).trim().split('\n').map(x=>JSON.parse(x));
    assert.equal(after.length,4);
    assert.deepEqual(after[3],{model:'gemini-neon',kind:'rejected',code:'MODEL_DOWNGRADE_REJECTED',observedMode:6,attribution:'different'});
}
