/* Independent read-only AG nightly selection. Only the published snapshot is read. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RSAgDaily = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';
  const MARKETS = ['tw', 'us'];
  const STATUS = new Set(['ok', 'failed']);
  const H1 = new Set(['confirmed', 'pending', 'failed']);
  const PRIORITY = new Set(['priority', 'observe']);
  const SYMBOL = {
    tw: /^(?:TWSE|TPEX):[0-9]{4,6}[A-Z]?$/,
    us: /^(?:NASDAQ|NYSE|AMEX):[A-Z][A-Z0-9]{0,6}(?:[.-][A-Z0-9]{1,3})?$/,
  };
  const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Taipei', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' });
  function dateParts(t) { return Object.fromEntries(dateFmt.formatToParts(t).filter(p => p.type !== 'literal').map(p => [p.type,p.value])); }
  function taipeiDate(t = new Date()) { const p=dateParts(t); return [p.year,p.month,p.day].join('-'); }
  function validDate(s) {
    if (typeof s !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(s+'T00:00:00Z');
    return Number.isFinite(+d) && d.toISOString().slice(0,10) === s;
  }
  function validUtc(s) {
    if (typeof s !== 'string' || !/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(s)) return false;
    if (!validDate(s.slice(0,10)) || +s.slice(11,13)>23 || +s.slice(14,16)>59 || +s.slice(17,19)>59) return false;
    return Number.isFinite(Date.parse(s));
  }
  function prior(s) { const d=new Date(s+'T00:00:00Z'); d.setUTCDate(d.getUTCDate()-1); return d.toISOString().slice(0,10); }
  function expectedRunDate(now = new Date()) {
    const p=dateParts(now); let d=taipeiDate(now);
    if (+p.hour < 20 || (+p.hour === 20 && +p.minute < 30)) d=prior(d);
    while (new Date(d+'T00:00:00Z').getUTCDay() === 6) d=prior(d);
    return d;
  }
  const obj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  const boundedString = (s,max,allowEmpty=false) => typeof s === 'string' && s.length<=max && (allowEmpty || s.trim().length>0);
  function validateSnapshot(raw, now = new Date()) {
    const fail=reason => ({kind:'invalid',reason,snapshot:null});
    if (!obj(raw) || raw.schema_version !== 1 || !validDate(raw.run_date) || !validUtc(raw.generated_at_utc) || !obj(raw.markets)) return fail('schema_version 或掃描時間無效');
    const issued = new Date(raw.generated_at_utc);
    if (issued.getTime()>now.getTime()+60000 || raw.run_date>taipeiDate(now) || taipeiDate(issued)!==raw.run_date) return fail('掃描日期或產生時間不一致');
    const markets={};
    const seen=new Set();
    for (const k of MARKETS) {
      const m=raw.markets[k];
      if (!obj(m) || !STATUS.has(m.status) || !Array.isArray(m.candidates) || m.candidates.length>100 || (!(m.status==='failed' && m.as_of_date==='') && !validDate(m.as_of_date)) || m.as_of_date>raw.run_date) return fail(k+' 市場日期、狀態或候選資料無效');
      if (m.status==='failed' && m.candidates.length!==0) return fail(k+' 市場失敗卻仍含候選');
      const candidates=[];
      for (const c of m.candidates) {
        if (!obj(c) || typeof c.symbol!=='string' || !SYMBOL[k].test(c.symbol) || !boundedString(c.name,100,true) || !boundedString(c.sector,120) || !boundedString(c.structure_reason,600) || !(c.rs===null || (typeof c.rs==='number' && Number.isFinite(c.rs) && c.rs>=0 && c.rs<=100)) || !H1.has(c.h1_status) || !PRIORITY.has(c.priority)) return fail(k+' 候選欄位無效');
        const key=k+':'+c.symbol.split(':')[1].replace(/\./g,'-');
        if (seen.has(key)) return fail(k+' 候選標的重複');
        seen.add(key);
        candidates.push({symbol:c.symbol,name:c.name,sector:c.sector,rs:c.rs,structure_reason:c.structure_reason,h1_status:c.h1_status,priority:c.priority});
      }
      markets[k]={as_of_date:m.as_of_date,status:m.status,candidates};
    }
    const snapshot={schema_version:1,run_date:raw.run_date,generated_at_utc:raw.generated_at_utc,markets};
    if (raw.run_date < expectedRunDate(now)) return {kind:'stale',reason:'晚間掃描尚未更新，已過期候選不顯示',snapshot};
    return {kind:'ready',snapshot};
  }
  function marketsForFilter(market) {
    return market === 'TW' ? ['tw'] : market === 'US' ? ['us'] : market === 'CRYPTO' ? [] : MARKETS;
  }
  function countCandidates(feed, market='ALL') {
    if (!feed || feed.kind!=='ready') return 0;
    return marketsForFilter(market).reduce((n,k)=>n+(feed.snapshot.markets[k].status==='ok'?feed.snapshot.markets[k].candidates.length:0),0);
  }
  return Object.freeze({validateSnapshot, expectedRunDate, taipeiDate, marketsForFilter, countCandidates});
});
