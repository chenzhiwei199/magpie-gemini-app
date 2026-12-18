import { createHash } from 'node:crypto';
import { CANONICAL_BUILT } from '../../src/openai-contract.mjs';

// One per authenticated loader, never shared through disk or a caller-provided handle.
// Hash the normalized messages, including images and the actual visible reply/call IDs.
function fingerprint(messages) {
  const hash = createHash('sha256');
  for (const m of messages) hash.update(JSON.stringify(m)).update('\n');
  return hash.digest('hex');
}

export function temporaryTurns() {
  const parents = new Map(), busy = new Set();
  return {
    begin(headers, epoch, body, signal, note = () => {}, referencesAllowed = false) {
      const id = headers.get('x-magpie-session');
      if (body.model !== 'gemini-neon' && body.model !== 'gemini-carbon') return;
      if (headers.get('x-magpie-caller-agent') !== 'codex') { note('caller'); return; }
      if (headers.has('x-magpie-caller-via')) { note('remote'); return; }
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '')) { note('session_id'); return; }
      const key = JSON.stringify([id, headers.get('x-magpie-subagent'), body.model]);
      const skip = epoch === undefined ? 'account' : body.native_search ? 'native_search' : null;
      if (skip) { note(skip); return; }
      // Remote image URLs can change even when their spelling does not.
      if (body[CANONICAL_BUILT].images.some(i => i.url)) { note('remote_image'); return; }
      const scope=JSON.stringify([key,epoch]);
      // Structured-output turns skip mutable parent continuation so they never disturb
      // the active conversation lease, while still keeping single-text, compression, and
      // immutable context-reference reuse within the same account/session scope.
      if (body.response_format) { note('response_format'); return { scope, end() {} }; }
      // Overlap loses only the mutable parent lease. A full independent turn
      // may still reuse immutable references, and must not release the owner.
      if(busy.has(key)){note('overlap');return {scope};}
      busy.add(key);
      const prior = parents.get(key);
      const messages = body.messages;
      const system = fingerprint(messages.filter(m => m.role === 'system' || m.role === 'developer'));
      const dialog = messages.filter(m => m.role !== 'system' && m.role !== 'developer');
      let reason = !prior ? 'no_parent' : prior.epoch !== epoch ? 'account_changed' :
        prior.time <= Date.now() - 15 * 60_000 ? 'expired' : prior.level !== body.thinking_level ? 'mode_changed' :
        prior.referencesAllowed !== referencesAllowed ? 'policy_changed' :
        prior.system !== system ? 'instructions_changed' : dialog.length <= prior.length ? 'not_extended' :
        fingerprint(dialog.slice(0,prior.length)) !== prior.digest ? 'history_changed' : null;
      const suffix = !reason && dialog.slice(prior.length);
      // After a model reply, only new external inputs may follow. No editing the old turn.
      const toolSet = fingerprint([body.tools,body.tool_choice,body.parallel_tool_calls ?? null]);
      // Retain conservative full prompts on tool policy changes, including rediscovery restrictions.
      reason ??= suffix.some(m => m.role !== 'user' && m.role !== 'tool') ? 'non_input_suffix' :
        toolSet !== prior.toolSet ? 'tools_changed' : prior.recovery !== body[CANONICAL_BUILT].recovery ? 'policy_changed' :
        suffix.some(m => Array.isArray(m.content)) ? 'new_attachment' : 'matched';
      note(reason);
      if (reason!=='matched') parents.delete(key);
      return {
        scope,
        // Before dispatch, the remote conversation cannot have advanced. Once
        // handed to the transport, even a connection error can be ambiguous.
        dispatched() { parents.delete(key); },
        ...(reason === 'matched' ? { handle: prior.handle, suffix, previousCalls: prior.callIds, afterRecovery:prior.afterRecovery } : {}),
        commit(result, handle, afterRecovery=false) {
          if (!handle || signal?.aborted || result.incomplete) return;
          const calls = result.calls ?? [];
          const reply = {role:'assistant',content: calls.length && !result.content ? null : (result.content || ''),
            ...(calls.length ? {tool_calls:calls.map(c => ({id:c.id,type:'function',function:{name:c.function.name,arguments:c.function.arguments}}))} : {})};
          const complete = [...dialog, reply];
          parents.set(key,{epoch, system, toolSet, recovery:body[CANONICAL_BUILT].recovery, level:body.thinking_level, afterRecovery, referencesAllowed,
            time:Date.now(), length:complete.length, digest:fingerprint(complete), handle,
            callIds:calls.map(c => ({id:c.id,name:c.function.name}))});
          if (parents.size > 32) parents.delete(parents.keys().next().value);
        },
        end() { busy.delete(key); },
      };
    },
  };
}
