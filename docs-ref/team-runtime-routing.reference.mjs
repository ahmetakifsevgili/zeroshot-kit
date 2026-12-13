import {spawnSync} from 'node:child_process';
import {now} from '../src/store.mjs';
import {authors} from '../src/policy.mjs';
import {poolFor,allowed,isStrong,strongHeadroom,tierFor} from './agent-policy.mjs';

export const quotaCmd='C:/Users/ahmet/AppData/Local/Programs/CodexBar/quota-live.cmd';
export const providers={codex:'codex',agy:'antigravity',claude:'claude'};
export const profiles={
  neon:{route:'agy',model:'gemini-4-neon-medium',effort:'medium'},
  opus:{route:'claude',model:'claude-opus-5-5',effort:'high'},
  sol:{route:'codex',model:'gpt-6.2-sol',effort:'medium'},
  astra:{route:'codex',model:'gpt-6.2-astra',effort:'high'},
  astra63:{route:'codex',model:'gpt-6.3-astra',effort:'high'},
  luna:{route:'codex',model:'gpt-6-luna',effort:'high'}
};
const pct=n=>Number.isFinite(n)&&n>=0&&n<=100;
const parseReset=(s,at,weekly)=>{
  if(s==='N/A')return null;
  const date=new Date(at);
  const [h,m]=s.slice(-5).split(':').map(Number);
  if(h>23||m>59)return null;
  if(weekly){
    const d=new Date(s.replace(' ','T')+':00');
    if(!Number.isFinite(+d)||+d<=at)return null;
    return d.toISOString();
  }
  date.setHours(h,m,0,0);if(+date<=at)date.setDate(date.getDate()+1);
  return date.toISOString();
};
export function parseLive(stdout,started=Date.now(),ended=Date.now(),source='quota-live.cmd'){
  const lines=stdout.replace(/^\uFEFF/,'').split(/\r?\n/);
  return Object.fromEntries(Object.entries(providers).map(([route,provider])=>{
    const found=lines.filter(l=>l.startsWith(provider+':'));
    const invalid=reason=>[route,{provider,route,source,reason,status:'UNKNOWN',ok:false,collectedAt:new Date(ended).toISOString()}];
    if(found.length!==1)return invalid('missing-or-duplicate');
    const row=found[0];
    const match=/^[a-z]+: 5h=(\d+(?:\.\d+)?)% \| weekly=(\d+(?:\.\d+)?)% \| reset=(N\/A|\d\d:\d\d) \| status=(OK|SKIP) \| wreset=(N\/A|\d{4}-\d\d-\d\d \d\d:\d\d)(?: \| wleft=(?:[0-9dhm]+|N\/A))?$/.exec(row);
    if(!match||/credit|api[-_ ]?key/i.test(source))return invalid('unverified-source-or-format');
    const fiveHour=+match[1],weekly=+match[2],status=match[4];
    const fiveReset=parseReset(match[3],ended,false),weeklyReset=parseReset(match[5],ended,true);
    if(!pct(fiveHour)||!pct(weekly)||!weeklyReset||(!fiveReset&&fiveHour>0)||ended-started>120000||ended<started)return invalid('missing-or-stale-window');
    if(status==='OK'&&(fiveHour>=80||weekly>=95))return invalid('threshold-conflict');
    return [route,{route,provider,source,liveRow:row,observedAt:new Date(started).toISOString(),
      collectedAt:new Date(ended).toISOString(),fiveHour,weekly,weeklyReset,fiveReset,
      status,ok:status==='OK',reason:status==='OK'?null:'quota-live-skip'}];
  }));
}
export function measure(){
  const start=Date.now();
  const p=spawnSync(process.env.ComSpec,['/d','/v:off','/c',quotaCmd],{windowsHide:true,encoding:'utf8',timeout:125000});
  return parseLive(p.status===0&&!p.error?p.stdout:'',start);
}
export function usable(q,at=Date.now()){
  return !!(q?.ok&&q.status==='OK'&&providers[q.route]===q.provider&&q.source&&!/credit|api[-_ ]?key/i.test(q.source)&&
    pct(q.fiveHour)&&pct(q.weekly)&&q.fiveHour<80&&q.weekly<95&&Date.parse(q.weeklyReset)>at&&
    (q.fiveReset?Date.parse(q.fiveReset)>at:q.fiveHour===0)&&
    [q.observedAt,q.collectedAt].every(d=>Date.parse(d)<=at+2000&&at-Date.parse(d)<=120000));
}
export function sample(before,after){
  const result={five:null,week:null,measuredAt:after?.collectedAt??null,scope:'shared-provider-window'};
  if(!after||after.provider!==before.provider||before.source!==after.source||after.status==='UNKNOWN'||
     !(Date.parse(after.observedAt)>Date.parse(before.collectedAt)))return result;
  for(const [k,m,r] of [['five','fiveHour','fiveReset'],['week','weekly','weeklyReset']]){
    if(before[r]&&before[r]===after[r]&&pct(after[m])&&after[m]>=before[m]&&Date.parse(after.collectedAt)<Date.parse(before[r])){
      result[k]=Number((after[m]-before[m]).toFixed(3));
    }
  }
  return result;
}
export function classify(c){
  const complex=c.targets.length>=4||c.targets.some(f=>/(?:auth|payment|migrations?|schema|permissions|security|session|billing)/i.test(f));
  if(c.risk&&!['small','normal','critical'].includes(c.risk))throw Error('Invalid risk level');
  if(complex)return 'critical';
  return c.risk||'normal';
}
const median=a=>{const n=a.filter(Number.isFinite).sort((a,b)=>a-b);return n.length?(n[Math.floor(n.length/2)]+n[Math.floor((n.length-1)/2)])/2:null};
export function learning(s){
  const rows=[];
  for(const job of s.list()){
    if(job.fixture||job.fixed||job.controlled||job.runtime!==2||!['completed','needs-manager'].includes(job.status))continue;
    const history=s.history(job.id).filter(a=>a.result&&a.profile);
    const verified=new Set(s.events(job.id).filter(e=>['approved','changes','test-confirmed','planned'].includes(e.kind))
      .map(e=>e.detail.attempt).filter(Boolean));
    for(const a of history){
      const writer=a.mode==='write';
      const finished=job.status==='completed';
      const passed=a.result.status==='completed'&&!a.result.wrongFile;
      rows.push({job:job.id,risk:job.risk,mode:a.mode,profile:a.profile,phase:a.phase,
        accepted:writer?(passed&&finished&&history.filter(h=>h.mode==='write').at(-1)?.id===a.id):
          passed&&(verified.has(a.id)||job.approval?.attempt===a.id||finished),
        firstPass:writer&&finished&&job.round===0&&history.filter(h=>h.mode==='write').length===1,
        cost:a.result.cost,usage:a.result.usage,durationMs:a.result.durationMs});
    }
  }
  return rows;
}
export function stats(data,profile,mode,risk){
  const set=data.filter(x=>x.profile===profile&&x.mode===mode&&x.risk===risk).slice(-40);
  const samples=set.filter(x=>Number.isFinite(x.cost?.five)&&Number.isFinite(x.cost?.week));
  const rate=set.length?set.filter(x=>x.accepted).length/set.length:null;
  return {n:set.length,success:rate,measured:samples.length,
    five:samples.length>=3?median(samples.map(x=>x.cost.five)):null,
    week:samples.length>=3?median(samples.map(x=>x.cost.week)):null};
}
export function rank(t,mode,windows,data=[],at=Date.now()){
  const risk=t.risk??classify(t.config);
  // Economical policy: Astra only for explicitly requested planning (see agent-policy.mjs).
  const pool=poolFor(mode,risk,t.config).filter(p=>allowed(p,mode,t.config));
  const locked=t.controlled&&mode==='write'?(t.phase==='primary'?'codex':t.phase==='backup'?'agy':t.writer):null;
  const rejected=[],candidates=[],resets=[];
  for(const [i,profile] of pool.entries()){
    const {route,model,effort}=profiles[profile],q=windows[route];
    const stat=stats(data,profile,mode,risk);
    const reject=reason=>rejected.push({profile,route,reason});
    if(mode!=='write'&&authors(t).has(route)){reject('author');continue}
    if(locked&&locked!==route){reject('controlled-role');continue}
    if(mode==='write'&&route===t.avoid&&risk!=='critical'){reject('handoff-source');continue}
    if(!usable(q,at)||q.route!==route){
      reject(q?.reason||'unavailable');
      if(q?.status==='SKIP'){
        const blocking=[q.weekly>=95&&q.weeklyReset,q.fiveHour>=80&&q.fiveReset].filter(Boolean).map(Date.parse);
        if(blocking.length)resets.push(Math.max(...blocking));
      }
      continue;
    }
    if(isStrong(profile)&&!strongHeadroom(q)){reject('strong-reserve');continue}
    if(stat.n>=5&&stat.success<.6){reject('low-acceptance');continue}
    if(stat.measured>=3&&(1.5*stat.five>80-q.fiveHour||1.5*stat.week>95-q.weekly)){reject('reserve');continue}
    const quality=stat.n>=5?Math.round(stat.success*10):null;
    // Capability requirements precede budget. Never infer percentages from tokens.
    const tier=tierFor(profile,mode,risk,t.config);
    const pressure=Math.max(q.fiveHour/80,q.weekly/95);
    const expiry=Date.parse(q.weeklyReset)-at<86400000&&q.weekly<=90;
    const observed=stat.measured>=3&&(stat.five>0||stat.week>0)?Math.max(stat.five/(80-q.fiveHour),stat.week/(95-q.weekly))/Math.max(.1,stat.success):null;
    candidates.push({profile,route,model,effort,stat,quality,tier,pressure,expiry,observed,i});
  }
  const calibrated=candidates.every(c=>c.quality!==null);
  const metered=candidates.every(c=>c.observed!==null);
  const compare=(a,b)=>b.tier-a.tier||
    (calibrated?b.quality-a.quality:0)||
    (metered?a.observed-b.observed:0)||
    (mode==='write'&&t.phase==='fix'?Number(b.route===t.writer)-Number(a.route===t.writer):0)||
    Number(b.expiry)-Number(a.expiry)||a.pressure-b.pressure||a.i-b.i;
  candidates.sort(compare);
  const ranked=candidates.filter((c,i)=>candidates.findIndex(x=>x.route===c.route)===i);
  return {risk,mode,candidates:ranked,rejected,chosen:ranked[0]??null,
    next:resets.length&&rejected.every(r=>['author','controlled-role','quota-live-skip','handoff-source'].includes(r.reason))?new Date(Math.min(...resets)).toISOString():null};
}
export function demoWindows(scenario){
  const row=(route,skip=false)=>({route,provider:providers[route],status:skip?'SKIP':'OK',ok:!skip,source:'fixture',
    reason:skip?'quota-live-skip':null,observedAt:now(),collectedAt:now(),weekly:8,fiveHour:skip?95:route==='agy'?20:10,
    fiveReset:new Date(Date.now()+3600000).toISOString(),weeklyReset:new Date(Date.now()+86400000*3).toISOString()});
  return Object.fromEntries(Object.keys(providers).map(route=>[route,row(route,scenario==='blocked'||scenario==='skip-primary'&&route==='codex')]));
}
