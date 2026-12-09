import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { createHash } from "node:crypto";
import * as db from "../lib/db.js";
import { config } from "../lib/config.js";
import { header } from "../lib/http.js";
import { maskPhone } from "../lib/phone.js";
import { tokenMatches } from "../lib/hash.js";

/**
 * GET /dashboard#token=...&member=...  — guardian / judge view. Static HTML. The token travels only in
 *                                        the URL fragment (never sent to servers or written to access
 *                                        logs); the page moves it into sessionStorage and strips it from
 *                                        the address bar, so it doesn't linger in history or screenshots.
 * GET /dashboard/data                  — recent calls JSON   (Authorization: Bearer <token> ONLY)
 * GET /dashboard/data?callId=..        — one call's transcript
 *
 * Tokens are never accepted in the query string: a query string ends up in server, proxy and
 * browser-history logs. Read-only; phone numbers are masked. Each family has its OWN token
 * (stored hashed on the member), so a family's link can never open another family's calls.
 */
export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const query = event.queryStringParameters ?? {};

  if (!event.rawPath.endsWith("/data")) {
    if ("token" in query) {
      // Old / hand-made link with the token in the query string. Don't serve the page from it,
      // so that link format can't spread, and never echo the token back.
      return html(400, LINK_FORMAT_PAGE);
    }
    return html(200, PAGE);
  }

  if ("token" in query) return json(400, { error: "Send the token in the Authorization header, not the URL." });
  const token = (header(event, "authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const memberId = query.member || config.defaultMemberId;
  const owner = token && memberId ? await db.getMember(memberId) : undefined;
  if (!owner || !tokenMatches(token, owner.dashboardTokenHash)) {
    return { ...json(401, { error: "unauthorized" }), headers: { ...JSON_HEADERS, "WWW-Authenticate": "Bearer" } };
  }

  const callId = query.callId;
  if (callId) {
    const call = await db.getCall(callId);
    if (!call || call.memberId !== memberId) return json(404, { error: "not found" });
    return json(200, { transcript: await db.getTranscript(callId) });
  }
  const calls = (await db.listCallRefs(memberId, 25)).map((c) => ({ ...c, from: maskPhone(c.from) }));
  return json(200, {
    member: { name: owner.name, protectionEnabled: owner.protectionEnabled, guardians: owner.guardians.length },
    calls,
    app: config.appName,
  });
}

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return { statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

function html(statusCode: number, body: string): APIGatewayProxyStructuredResultV2 {
  return { statusCode, headers: PAGE_HEADERS, body };
}

const STYLE = `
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
`;

const SCRIPT = `
// The access token arrives in the URL fragment, is kept in sessionStorage (this tab only), and is
// removed from the address bar straight away. It is only ever sent in the Authorization header.
const KEY='guardline.dashboard';
const h=new URLSearchParams(location.hash.slice(1));
if(h.get('token')){sessionStorage.setItem(KEY,JSON.stringify({token:h.get('token'),member:h.get('member')||''}));history.replaceState(null,'',location.pathname)}
let auth={};try{auth=JSON.parse(sessionStorage.getItem(KEY)||'{}')}catch(e){}
const TOKEN=auth.token||'';const MEMBER=auth.member||'';
const base=location.pathname.replace(/\\/$/,'')+'/data?'+(MEMBER?'member='+encodeURIComponent(MEMBER):'');
const api=(u)=>fetch(u,{headers:{Authorization:'Bearer '+TOKEN},cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'});
const LABEL={screening:'Screening now',connected:'Connected',message:'Message taken',verifying:'Verifying claim',blocked:'Blocked',blocked_list:'Blocklisted',auto_rejected:'Auto-rejected',advisor:'Advisor call',abandoned:'Caller hung up',ended:'Ended',failed:'Failed'};
const STATE={verified:['Verified','low'],lower_risk_unverified:['Lower risk, unverified','low'],uncertain:['Uncertain: needs verification','medium'],high_risk:['High risk','high']};
const VER={pending:'Verification pending',calling:'Calling the official number…',verified:'Confirmed by the organisation',denied:'Organisation denied making the call',unresolved:'Could not confirm',handed_to_member:'Member given official contact details'};
const OUTCLS={connected:'low',message:'neutral',verifying:'medium',blocked:'high',blocked_list:'high',auto_rejected:'high',advisor:'neutral',abandoned:'neutral',ended:'neutral',failed:'high',screening:'medium'};
const el=(t,c,txt)=>{const e=document.createElement(t);if(c)e.className=c;if(txt!==undefined)e.textContent=txt;return e};
let stopped=false;
function signedOut(msg){stopped=true;sessionStorage.removeItem(KEY);const box=document.getElementById('calls');box.textContent='';box.append(el('div','empty',msg));document.getElementById('status').textContent=''}
async function load(){
 if(!TOKEN){signedOut('Open the dashboard link from your Guardline text message to sign in.');return}
 try{const r=await api(base);if(r.status===401){signedOut('This dashboard link is invalid or has been changed. Open the latest link from your Guardline text message.');return}
  if(!r.ok)throw new Error(r.status);render(await r.json())}catch(e){document.getElementById('status').textContent='Offline ('+e.message+')'}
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
   const r=await api(base+'&callId='+encodeURIComponent(c.callId));const j=r.ok?await r.json():{};
   (j.transcript||[]).forEach(t=>{const p=el('div','t');p.append(el('b','',t.role==='user'?'Caller':'Guardline'),document.createTextNode(t.text+(t.interrupted?' …(interrupted)':'')));det.append(p)});
   if(!(j.transcript||[]).length)det.append(el('div','meta','No transcript.'))});
  card.append(det);box.append(card);
 }
}
load();
// Poll only while the tab is visible and no transcript is open.
setInterval(()=>{if(!stopped&&!document.hidden&&!document.querySelector('details[open]'))load()},4000);
document.addEventListener('visibilitychange',()=>{if(!stopped&&!document.hidden)load()});
`;

const sha256b64 = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");

/**
 * Strict CSP: only this page's own inline script and style (pinned by hash) may run, data can only
 * be fetched from this origin, and the page can't be framed (clickjacking).
 */
const CSP = [
  "default-src 'none'",
  `script-src 'sha256-${sha256b64(SCRIPT)}'`,
  `style-src 'sha256-${sha256b64(STYLE)}'`,
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": CSP,
};

const PAGE = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Guardline: family dashboard</title>
<style>${STYLE}</style></head><body>
<header><h1><span>Guardline</span> family dashboard</h1><div id="status" class="meta"></div></header>
<main><div id="calls"><div class="empty">Loading…</div></div></main>
<script>${SCRIPT}</script></body></html>`;

const LINK_FORMAT_PAGE = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Guardline: link format</title>
<style>${STYLE}</style></head><body>
<header><h1><span>Guardline</span> family dashboard</h1></header>
<main><div class="empty">This link puts the access token in the wrong place, where it can end up in logs.<br>
Use the link from your Guardline text message, which has the form <b>/dashboard#token=…</b> (with <b>#</b>, not <b>?</b>).<br>
If this link was shared anywhere, ask your family admin to change the dashboard token.</div></main>
</body></html>`;
