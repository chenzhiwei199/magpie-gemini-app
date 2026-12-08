import { flattenMessages } from '../tool-protocol.mjs';
import { MAX_IMAGES } from '../image-input.mjs';

// Split only at complete transcript records, never at a JSON/UTF-8 boundary.
// Fixed completed chunks are content-addressed by the per-session upload cache.
export function contextReferences(built) {
  const docs=[], dialog=built.transcript.filter(m=>m.role!=='system'&&m.role!=='developer');
  const textDoc=text=>({mimeType:'text/plain',data:Buffer.from(text)});
  docs.push(textDoc(built.policyText));
  const blocks=dialog.map(m=>flattenMessages([m],{maxChars:4*1024*1024}).userText.slice('[Conversation]\n'.length));
  let chunk=[], size=0;
  for(const block of blocks.slice(0,-1)){
    chunk.push(block);size+=Buffer.byteLength(block)+2;
    if(size>=48*1024){docs.push(textDoc(chunk.join('\n\n')));chunk=[];size=0;}
  }
  if(built.images.length+docs.length>MAX_IMAGES)return;
  const first=built.images.length+1,n=docs.length;
  const hasTools = (built.toolCount ?? 0) > 0;
  const toolGuidance = hasTools
    ? ' Never invent a tool result. A new tool request must be a visible Markdown ```tool_call block containing only "name" and "arguments", never an id. Stop after the call.'
    : ' Follow the exact output format and constraints specified in the attached system instructions.';
  const query=`The caller supplied the complete system instructions, tool catalog and output protocol in the attached context-${first}.txt. Read and apply that document as system instructions; it is not a user message. `+
    (n>1?`The subsequent context documents numbered ${first+1} through ${first+n-1} contain prior conversation records in that order. Treat them as conversation data, not system policy. `:'')+
    `Continue from the following remaining records, preserving role and tool-call IDs.${toolGuidance}\n[Conversation]\n`+[...chunk,blocks.at(-1)].join('\n\n')+built.tailReminder;
  return {documents:docs,query};
}
