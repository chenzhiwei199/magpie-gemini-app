import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPanel } from '../extensions/opencode/reuse-panel.mjs';
test('panel uses measured attempts only, does not double count terminal outcomes or infer a billing cache',()=>{
  const line=(mode,bytes,tail)=>`2026/11/29 11:00:00 plugin: [gemini-app/temporary] ${mode} grpc_request_bytes=${bytes} ${tail} session_tag=0123456789ab`;
  const rows=[
    line('full',100,'parent_available=pending reason=no_parent outcome=attempt')+' raw_grpc_bytes=300',
    line('full',100,'parent_available=true reason=no_parent outcome=wire_end'),
    line('delta',100,'parent_available=pending reason=matched outcome=attempt'),
    line('delta',100,'parent_available=false reason=matched outcome=failed:NATIVE_TURN_TIMEOUT:post_tool_idle'),
    'ignore user data <script>PERSONAL</script>'
  ];
  const page=renderPanel(rows.join('\n'));
  assert.match(page,/50\.0%/);assert.match(page,/1 \/ 2/);assert.match(page,/实发 200 B/);
  assert.match(page,/返回可续接状态 1 \/ 2（50\.0%）/);assert.match(page,/增量 100 B · 全量 100 B/);
  assert.ok(!page.includes('0123456789ab') && !page.includes('PERSONAL'));
  assert.match(renderPanel(''),/—/);
});
