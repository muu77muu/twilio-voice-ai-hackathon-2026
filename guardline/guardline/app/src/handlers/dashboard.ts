import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { timingSafeEqual } from "node:crypto";
import * as db from "../lib/db.js";
import { config, getSecrets } from "../lib/config.js";
import { maskPhone } from "../lib/phone.js";

/**
 * GET /dashboard?token=...                 — guardian / judge view (HTML, polls the JSON below)
 * GET /dashboard/data?token=...            — recent calls JSON
 * GET /dashboard/data?token=...&callId=..  — one call's transcript
 * Read-only and token-protected; phone numbers are masked.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const token = event.queryStringParameters?.token ?? "";
  const { dashboardToken } = await getSecrets();
  if (!dashboardToken || !safeEqual(token, dashboardToken)) return { statusCode: 401, body: "Unauthorized" };

  const memberId = event.queryStringParameters?.member || config.defaultMemberId;
  if (event.rawPath.endsWith("/data")) {
    const callId = event.queryStringParameters?.callId;
    if (callId) {
      const call = await db.getCall(callId);
      if (!call || call.memberId !== memberId) return json(404, { error: "not found" });
      return json(200, { transcript: await db.getTranscript(callId) });
    }
    const member = await db.getMember(memberId);
    const calls = (await db.listCallRefs(memberId, 25)).map((c) => ({ ...c, from: maskPhone(c.from) }));
    return json(200, {
      member: member ? { name: member.name, protectionEnabled: member.protectionEnabled, guardians: member.guardians.length } : null,
      calls,
      app: config.appName,
    });
  }
  return { statusCode: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }, body: PAGE };
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return { statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) };
}

const PAGE = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Guardline: family dashboard</title>
<style>
:root{--bg:#f6f5f1;--card:#fff;--ink:#1c1f23;--mute:#6b7178;--line:#e4e2dc;--low:#2f7d4f;--med:#b7791f;--high:#c0392b;--accent:#24456b}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--card:#1d2025;--ink:#e9e7e2;--mute:#9aa0a6;--line:#2c3036}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--ink)}
header{padding:20px 24px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
h1{font-size:20px;margin:0}h1 span{color:var(--accent)}.pill{padding:3px 10px;border-radius:99px;font-size:13px;font-weight:600}
main{max-width:980px;margin:0 auto;padding:20px 16px}.empty{color:var(--mute);text-align:center;padding:48px}
.call{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:baseline}
.who{font-weight:600}.meta{color:var(--mute);font-size:13px}.flags{margin:8px 0 0;padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:6px}
.flags li{font-size:12px;border:1px solid var(--line);border-radius:6px;padding:1px 7px}
.meter{height:6px;background:var(--line);border-radius:3px;margin-top:8px;overflow:hidden}.meter i{display:block;height:100%}
.out{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;padding:2px 8px;border-radius:6px;color:#fff}
.low{background:var(--low)}.medium{background:var(--med)}.high{background:var(--high)}
details{margin-top:8px}summary{cursor:pointer;color:var(--accent);font-size:13px}.t{font-size:14px;margin:4px 0}.t b{display:inline-block;min-width:76px;color:var(--mute);font-weight:600}
.live{width:8px;height:8px;border-radius:50%;background:var(--low);display:inline-block;margin-right:6px;animation:p 1.6s infinite}@keyframes p{50%{opacity:.3}}
</style></head><body>
<header><h1><span>Guardline</span> family dashboard</h1><div id="status" class="meta"></div></header>
<main><div id="calls"><div class="empty">Loading…</div></div></main>
<script>
const q=new URLSearchParams(location.search);const base=location.pathname.replace(/\\/$/,'')+'/data?'+q.toString();
const LABEL={screening:'Screening now',connected:'Connected',message:'Message taken',blocked:'Blocked',blocked_list:'Blocklisted',auto_rejected:'Auto-rejected',allowlisted:'Trusted contact',advisor:'Advisor call',abandoned:'Caller hung up',ended:'Ended',failed:'Failed'};
const el=(t,c,txt)=>{const e=document.createElement(t);if(c)e.className=c;if(txt!==undefined)e.textContent=txt;return e};
async function load(){
 try{const r=await fetch(base);if(!r.ok)throw new Error(r.status);const d=await r.json();render(d)}catch(e){document.getElementById('status').textContent='Offline ('+e.message+')'}
}
function render(d){
 const s=document.getElementById('status');s.textContent='';const dot=el('span','live');s.append(dot,(d.member?d.member.name+': protection '+(d.member.protectionEnabled?'ON':'PAUSED'):'No member')+' · updates every 4s');
 const box=document.getElementById('calls');box.textContent='';
 if(!d.calls.length){box.append(el('div','empty','No calls yet. Call the Guardline number to try it.'));return}
 for(const c of d.calls){
  const card=el('div','call');const top=el('div','row');
  const left=el('div');left.append(el('div','who',c.claimedIdentity||(c.mode==='advisor'?'Member asked for advice':'Unidentified caller')));
  left.append(el('div','meta',new Date(c.createdAt).toLocaleString()+' · '+c.from+(c.purpose?' · '+c.purpose:'')));
  const out=el('span','out '+(c.outcome==='connected'||c.outcome==='allowlisted'?'low':c.band),LABEL[c.outcome]||c.outcome);
  top.append(left,out);card.append(top);
  if(c.mode!=='advisor'){const m=el('div','meter');const i=el('i',c.band);i.style.width=Math.max(3,c.score)+'%';m.append(i);card.append(m);
   card.append(el('div','meta','Risk '+c.score+'/100'+(c.verifiedAgent?' · Verified AI agent: '+c.verifiedAgent:'')));}
  if(c.message)card.append(el('div','t','Message: '+c.message));
  if(c.flags&&c.flags.length){const ul=el('ul','flags');c.flags.forEach(f=>ul.append(el('li','',f)));card.append(ul)}
  const det=el('details');const sum=el('summary','','Transcript');det.append(sum);
  det.addEventListener('toggle',async()=>{if(!det.open||det.dataset.loaded)return;det.dataset.loaded=1;
   const r=await fetch(base+'&callId='+encodeURIComponent(c.callId));const j=await r.json();
   (j.transcript||[]).forEach(t=>{const p=el('div','t');p.append(el('b','',t.role==='user'?'Caller':'Guardline'),document.createTextNode(t.text+(t.interrupted?' …(interrupted)':'')));det.append(p)});
   if(!(j.transcript||[]).length)det.append(el('div','meta','No transcript.'))});
  card.append(det);box.append(card);
 }
}
load();setInterval(()=>{if(!document.querySelector('details[open]'))load()},4000);
</script></body></html>`;
