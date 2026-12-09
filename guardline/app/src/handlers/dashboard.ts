import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import * as db from "../lib/db.js";
import { config } from "../lib/config.js";
import { maskPhone } from "../lib/phone.js";
import { tokenMatches } from "../lib/hash.js";

/**
 * GET /dashboard#token=...&member=...      — guardian / judge view. Static HTML; the token sits in
 *                                            the URL fragment, which browsers never send to servers
 *                                            or write into access logs.
 * GET /dashboard/data                      — recent calls JSON   (Authorization: Bearer <token>)
 * GET /dashboard/data?callId=..            — one call's transcript
 * Read-only; phone numbers are masked. Each family has its OWN token (stored hashed on the
 * member), so a family's link can never open another family's calls.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  if (!event.rawPath.endsWith("/data")) {
    return { statusCode: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }, body: PAGE };
  }
  const auth = event.headers?.authorization ?? event.headers?.Authorization ?? "";
  const token = auth.replace(/^Bearer\s+/i, "") || (event.queryStringParameters?.token ?? "");
  const memberId = event.queryStringParameters?.member || config.defaultMemberId;
  const owner = await db.getMember(memberId);
  if (!owner || !tokenMatches(token, owner.dashboardTokenHash)) return { statusCode: 401, body: "Unauthorized" };

  {
    const callId = event.queryStringParameters?.callId;
    if (callId) {
      const call = await db.getCall(callId);
      if (!call || call.memberId !== memberId) return json(404, { error: "not found" });
      return json(200, { transcript: await db.getTranscript(callId) });
    }
    const member = owner;
    const calls = (await db.listCallRefs(memberId, 25)).map((c) => ({ ...c, from: maskPhone(c.from) }));
    return json(200, {
      member: member ? { name: member.name, protectionEnabled: member.protectionEnabled, guardians: member.guardians.length } : null,
      calls,
      app: config.appName,
    });
  }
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
.low{background:var(--low)}.medium{background:var(--med)}.high{background:var(--high)}.neutral{background:var(--mute)}
.state{font-size:13px;font-weight:600;margin-top:8px}.ev{margin:6px 0 0;padding:0;list-style:none;font-size:13px}.ev li{margin:2px 0}
.ev .for{color:var(--low)}.ev .against{color:var(--high)}.ev .neutral{color:var(--mute)}
.ver{margin-top:8px;font-size:13px;border-left:3px solid var(--accent);padding-left:8px}
details{margin-top:8px}summary{cursor:pointer;color:var(--accent);font-size:13px}.t{font-size:14px;margin:4px 0}.t b{display:inline-block;min-width:76px;color:var(--mute);font-weight:600}
.live{width:8px;height:8px;border-radius:50%;background:var(--low);display:inline-block;margin-right:6px;animation:p 1.6s infinite}@keyframes p{50%{opacity:.3}}
</style></head><body>
<header><h1><span>Guardline</span> family dashboard</h1><div id="status" class="meta"></div></header>
<main><div id="calls"><div class="empty">Loading…</div></div></main>
<script>
const h=new URLSearchParams(location.hash.slice(1));const q=new URLSearchParams(location.search);
const TOKEN=h.get('token')||q.get('token')||'';const MEMBER=h.get('member')||q.get('member')||'';
if(q.get('token')){history.replaceState(null,'',location.pathname+'#token='+encodeURIComponent(TOKEN)+(MEMBER?'&member='+encodeURIComponent(MEMBER):''))}
const base=location.pathname.replace(/\\/$/,'')+'/data?'+(MEMBER?'member='+encodeURIComponent(MEMBER):'');
const api=(u)=>fetch(u,{headers:{Authorization:'Bearer '+TOKEN}});
const LABEL={screening:'Screening now',connected:'Connected',message:'Message taken',verifying:'Verifying claim',blocked:'Blocked',blocked_list:'Blocklisted',auto_rejected:'Auto-rejected',advisor:'Advisor call',abandoned:'Caller hung up',ended:'Ended',failed:'Failed'};
const STATE={verified:['Verified','low'],lower_risk_unverified:['Lower risk, unverified','low'],uncertain:['Uncertain: needs verification','medium'],high_risk:['High risk','high']};
const VER={pending:'Verification pending',calling:'Calling the official number…',verified:'Confirmed by the organisation',denied:'Organisation denied making the call',unresolved:'Could not confirm',handed_to_member:'Member given official contact details'};
const OUTCLS={connected:'low',message:'neutral',verifying:'medium',blocked:'high',blocked_list:'high',auto_rejected:'high',advisor:'neutral',abandoned:'neutral',ended:'neutral',failed:'high',screening:'medium'};
const el=(t,c,txt)=>{const e=document.createElement(t);if(c)e.className=c;if(txt!==undefined)e.textContent=txt;return e};
async function load(){
 try{const r=await api(base);if(!r.ok)throw new Error(r.status);const d=await r.json();render(d)}catch(e){document.getElementById('status').textContent='Offline ('+e.message+')'}
}
function render(d){
 const s=document.getElementById('status');s.textContent='';const dot=el('span','live');s.append(dot,(d.member?d.member.name+': protection '+(d.member.protectionEnabled?'ON':'PAUSED'):'No member')+' · updates every 4s');
 const box=document.getElementById('calls');box.textContent='';
 if(!d.calls.length){box.append(el('div','empty','No calls yet. Call the Guardline number to try it.'));return}
 for(const c of d.calls){
  const card=el('div','call');const top=el('div','row');
  const left=el('div');left.append(el('div','who',c.claimedIdentity||(c.mode==='advisor'?'Member asked for advice':'Unidentified caller')));
  left.append(el('div','meta',new Date(c.createdAt).toLocaleString()+' · '+c.from+(c.purpose?' · '+c.purpose:'')));
  const out=el('span','out '+(OUTCLS[c.outcome]||'neutral'),LABEL[c.outcome]||c.outcome);
  top.append(left,out);card.append(top);
  if(c.mode!=='advisor'&&STATE[c.decision]){const st=el('div','state');st.style.color='var(--'+({low:'low',medium:'med',high:'high'})[STATE[c.decision][1]]+')';st.textContent=STATE[c.decision][0];card.append(st)}
  if(c.verification){const v=el('div','ver');v.textContent=c.verification.orgName+': '+(VER[c.verification.status]||c.verification.status)+(c.verification.reference?' (ref '+c.verification.reference+')':'')+(c.verification.simulated?' · simulated desk':'');card.append(v)}
  if(c.message)card.append(el('div','t','Message: '+c.message));
  if(c.evidence&&c.evidence.length){const ul=el('ul','ev');c.evidence.forEach(e=>{const li=el('li',e.kind,(e.kind==='for'?'+ ':e.kind==='against'?'− ':'· ')+e.text);ul.append(li)});card.append(ul)}
  const det=el('details');const sum=el('summary','','Transcript');det.append(sum);
  det.addEventListener('toggle',async()=>{if(!det.open||det.dataset.loaded)return;det.dataset.loaded=1;
   const r=await api(base+'&callId='+encodeURIComponent(c.callId));const j=await r.json();
   (j.transcript||[]).forEach(t=>{const p=el('div','t');p.append(el('b','',t.role==='user'?'Caller':'Guardline'),document.createTextNode(t.text+(t.interrupted?' …(interrupted)':'')));det.append(p)});
   if(!(j.transcript||[]).length)det.append(el('div','meta','No transcript.'))});
  card.append(det);box.append(card);
 }
}
load();setInterval(()=>{if(!document.querySelector('details[open]'))load()},4000);
</script></body></html>`;
