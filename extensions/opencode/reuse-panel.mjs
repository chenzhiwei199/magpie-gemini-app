import { open, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';

const panel = new URL('../../.usage-panel/index.html',import.meta.url);
const log = `${homedir()}/Library/Logs/magpie/app.log`;
let timer;
export function renderPanel(lines) {
  const rows=[], sealed=[];
  for(const line of lines.split('\n')){
    const m = line.match(/\[gemini-app\/temporary\] (full|delta) grpc_request_bytes=(\d+) parent_available=pending reason=\w+ outcome=attempt session_tag=[0-9a-f]{12}(?: raw_grpc_bytes=(\d+))?(?: doc_uploaded_bytes=(\d+) doc_reused_bytes=(\d+))?$/);
    if(m){rows.push({hit:m[1]==='delta',bytes:Number(m[2]),raw:Number(m[3]??m[2]),uploaded:Number(m[4]??0),reused:Number(m[5]??0)}); if(rows.length>50)rows.shift();continue;}
    const end=line.match(/\[gemini-app\/temporary\] (?:full|delta) grpc_request_bytes=\d+ parent_available=(true|false) reason=\w+ outcome=(\S+) session_tag=[0-9a-f]{12}(?: raw_grpc_bytes=\d+)?(?: doc_uploaded_bytes=\d+ doc_reused_bytes=\d+)?$/);
    if(end){sealed.push(end[1]==='true'&&['wire_end','wire_end_recovered'].includes(end[2]));if(sealed.length>50)sealed.shift();}
  }
  const hits=rows.filter(r=>r.hit).length, bytes=rows.reduce((a,r)=>a+r.bytes,0), raw=rows.reduce((a,r)=>a+r.raw,0);
  const pct = (a,b) => b ? (100*a/b).toFixed(1)+'%' : '—';
  const uploaded=rows.reduce((s,r)=>s+r.uploaded,0), reused=rows.reduce((s,r)=>s+r.reused,0);
  const count=sealed.filter(Boolean).length;
  const recent=rows.slice(-8).reverse().map(r=>`${r.hit?'增量':'全量'} ${r.bytes.toLocaleString('en-US')} B`).join(' · ')||'—';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>body{margin:8px;font:14px system-ui}p{margin:.45em 0}small{opacity:.75}</style><script src="_magpie/bridge.js" defer></script><p><b>本地续接尝试率 ${pct(hits,rows.length)}</b>　${hits} / ${rows.length} 次使用已确认的父会话。</p><p>返回可续接状态 ${count} / ${sealed.length}（${pct(count,sealed.length)}）；需要模型完成和正常结束信号。</p><p>最近生成请求（从新到旧）：${recent}。</p><p>原文附件复用率 ${pct(reused,reused+uploaded)}（按正文体积）；新传 ${uploaded.toLocaleString('en-US')} B，复用 ${reused.toLocaleString('en-US')} B。</p><p>生成请求实发 ${bytes.toLocaleString('en-US')} B；比未编码请求体少传 ${pct(raw-bytes,raw)}。</p><small>按本机日志各取最近至多 50 次尝试或结束记录，含重试。请求列表的输入是完整上下文估算。Google 未报告服务端 token 缓存命中率。这不是账单或订阅扣减。</small> <button type="button">刷新</button><script src="refresh.js" defer></script></html>`;
}
export async function refreshPanel() {
  const file=await open(log,'r');
  let text;
  try {
    const {size}=await file.stat(), n=Math.min(size,2*1024*1024), buf=Buffer.alloc(n);
    const {bytesRead}=await file.read(buf,0,n,size-n);
    text=buf.toString('utf8',0,bytesRead);
    if(size>n) text=text.slice(text.indexOf('\n')+1);
  } finally {await file.close();}
  const tmp=new URL(`index.${process.pid}.tmp`,panel);
  await writeFile(tmp,renderPanel(text),{mode:0o600});
  await rename(tmp,panel);
}
// Only the local Magpie fetch calls this. The log is the source, not a new
// cache ledger. No IDs, prompts or auth values are written into the panel.
export function schedulePanel() {
  if(timer)return;
  timer=setTimeout(async()=>{
    try {await refreshPanel();} catch(e) {console.error('[gemini-app/panel] update failed:',e.code??'IO');}
    finally {timer=undefined;}
  },600);
  timer.unref?.();
}
