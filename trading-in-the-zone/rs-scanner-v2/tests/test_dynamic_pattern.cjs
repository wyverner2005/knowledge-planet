const assert=require('node:assert/strict'),D=require('../dynamic-pattern-capture.js'),RS=require('../range-pattern-source.js');
const H=14400000,L=1800000,now=Date.UTC(2026,11,26,16),bars=(n,dt)=>Array.from({length:n},(_,i)=>{const time=now-n*dt+i*dt;return {time,closeTime:time+dt,open:100+i/100,high:102+i/100,low:99+i/100,close:101+i/100,volume:10+i};});
(async()=>{
const high=D.normalize({candles:bars(100,H)},'4h','CRYPTO',now-1),low=D.normalize({candles:bars(320,L)},'30m','CRYPTO',now-1);
assert.equal(high.length,99);assert.equal(low.length,319);
const times=D.timeline(high,low),anchor=times.at(-10),start=times.at(-30),end=times.at(-1);
const clean=D.slice(high,low,anchor),poison=D.slice(high,[...low,{...low.at(-1),time:now+1,closeTime:now+L,high:1e12}],anchor);
assert.deepEqual(clean,poison);assert.ok(clean.high.candles.every(b=>b.closeTime<=anchor)&&clean.low.candles.every(b=>b.closeTime<=anchor));
const item={marketCode:'CRYPTO',defaultMarket:'BN-FUT',apiSymbol:'TESTUSDT',raw:'BINANCE:TESTUSDT.P',displaySymbol:'TESTUSDT.P'},meta=D.instrument(item);
assert.throws(()=>D.instrument({...item,defaultMarket:'BN-SPOT'}));assert.throws(()=>D.instrument({...item,raw:'BYBIT:TESTUSDT.P'}));
const r=await D.makeRecord(meta,high,low,anchor,start,end,'BREAKOUT','fixture',now,true);
const envelope={schema_version:'0.1.0',status:'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',records:[r,r]};assert.equal((await D.validateBackup(envelope,now)).length,1);
const bad=structuredClone(envelope);bad.records[0].frozen.low[0].volume+=1;await assert.rejects(D.validateBackup(bad,now),/雜湊/);
const conflicting={...envelope,records:[structuredClone(r),structuredClone(r)]};conflicting.records[1].feedback.note='different';await assert.rejects(D.validateBackup(conflicting,now),/不同版本/);
const badHash={...envelope,records_sha256:'0'.repeat(64)};await assert.rejects(D.validateBackup(badHash,now),/整份備份/);
const badFuture=structuredClone(envelope);badFuture.records[0].frozen.low.at(-1).closeTime=now;await assert.rejects(D.validateBackup(badFuture,now),/時間錯誤/);
assert.ok(r.frozen.low.every(b=>b.closeTime<=anchor)&&r.continuation.low.every(b=>b.closeTime>anchor));
assert.equal(r.feedback.review_timing,'POST_OUTCOME');assert.equal(r.capture_id,(await D.makeRecord(meta,high,low,anchor,start,end,'BREAKOUT','other')).capture_id);
assert.notEqual(r.capture_id,(await D.makeRecord(meta,high,low,anchor,start,end,'RETEST','other')).capture_id);
const stock=bars(80,3600000).map(({closeTime,...b})=>b);stock[2].volume=0;const s=D.normalize({candles:stock},'1h','TW',now);
assert.equal(s.length,78);assert.equal(s[0].actualCloseTime,null);assert.equal(s[0].closeTime,stock[1].time);assert.ok(!s.some(b=>b.time===stock.at(-1).time));
assert.throws(()=>D.normalize({candles:[...bars(4,H).slice(0,2),bars(4,H).at(-1)]},'4h','CRYPTO',now));
// Range-request replay (P0): pure historical interval starts revealed over the
// whole interval, cursor on the first valid closed bar; event anchors stay blind.
assert.equal(D.isRangeRequest({range_request:{anchor_kind:'FIRST_AVAILABLE_BAR_NOT_TRADE'}}),true);
assert.equal(D.isRangeRequest({range_request:{start_utc:'2026-12-20T00:00:00Z',end_utc:'2026-12-21T00:00:00Z'}}),true);
assert.equal(D.isRangeRequest({range_request:null}),false);
assert.equal(D.isRangeRequest({}),false);
const rangeInitial=D.initialReplay({times,start:times.at(-40),end,anchor:times.at(-40),rangeRequest:true});
assert.equal(rangeInitial.revealed,true);
assert.deepEqual(rangeInitial.visible,times.slice(-40));
assert.equal(rangeInitial.cursor,times.at(-40));
assert.equal(rangeInitial.canPlay,true);assert.equal(rangeInitial.playDisabledReason,'');
// Stepping is still asOf=cursor: the first cursor sees no later bar, the next sees exactly one more low bar.
const step0=D.slice(high,low,rangeInitial.visible[0]),step1=D.slice(high,low,rangeInitial.visible[1]);
assert.ok(step0.low.candles.every(b=>b.closeTime<=rangeInitial.visible[0]));
assert.equal(step1.low.candles.length,step0.low.candles.length+1);
// Non-range blind default: capped at anchor, cursor on anchor; reveal opens the rest.
const blindInitial=D.initialReplay({times,start,end,anchor,rangeRequest:false});
assert.equal(blindInitial.revealed,false);assert.equal(blindInitial.cursor,anchor);
assert.equal(blindInitial.visible.at(-1),anchor);assert.ok(!blindInitial.visible.includes(times.at(-1)));
assert.deepEqual(D.replayView({times,start,end,anchor,revealed:true}).visible,times.slice(-30));
// Explicitly hiding a range again (blind toggle) caps at its first bar and explains why play is off.
const rangeHidden=D.replayView({times,start:times.at(-40),end,anchor:times.at(-40),revealed:false,rangeRequest:true});
assert.deepEqual(rangeHidden.visible,[times.at(-40)]);assert.equal(rangeHidden.canPlay,false);
assert.match(rangeHidden.playDisabledReason,/尚未揭示/);
// timeline<=1 never pretends to play, with an explicit reason.
const single=D.initialReplay({times:[end],start:end,end,anchor:end,rangeRequest:true});
assert.equal(single.canPlay,false);assert.match(single.playDisabledReason,/只有 1 個/);
const empty=D.initialReplay({times:[],start,end,anchor:start,rangeRequest:true});
assert.equal(empty.canPlay,false);assert.match(empty.playDisabledReason,/只有 0 個/);
// Unsorted/duplicate/non-finite times are sanitized to a sorted unique timeline.
assert.deepEqual(D.replayView({times:[end,start,start,NaN,anchor],start,end,anchor,revealed:true}).visible,[start,anchor,end]);
// End-to-end makeRangeRecord: anchor is the first interval bar, frozen ends
// there, continuation carries the rest, and initial replay covers it all.
const dailyEnd=Date.UTC(2026,11,26),daily=Array.from({length:80},(_,i)=>{const time=dailyEnd-(80-i)*86400000;return {time,closeTime:time+86400000,open:100,high:102,low:99,close:101,volume:10+i};});
const rangeRec=await D.makeRangeRecord(
  {market:'CRYPTO',provider:'TESTUSDT',symbol:'TESTUSDT',start:times.at(-40),end},
  {high:{candles:bars(100,H)},low:{candles:bars(320,L)},daily:{candles:daily},exchange:'BINANCE',currency:'USDT'},
  'range fixture',now);
assert.equal(Date.parse(rangeRec.anchor_utc),times.at(-40));
assert.equal(Date.parse(rangeRec.range_start_utc),times.at(-40));
assert.equal(Date.parse(rangeRec.range_end_utc),end);
assert.ok(rangeRec.frozen.low.every(b=>b.closeTime<=times.at(-40)));
assert.ok(rangeRec.continuation.low.length>0&&rangeRec.continuation.low.every(b=>b.closeTime>times.at(-40)&&b.closeTime<=end));
const recTimes=D.timeline(rangeRec.frozen.high.concat(rangeRec.continuation.high),rangeRec.frozen.low.concat(rangeRec.continuation.low));
const recInitial=D.initialReplay({times:recTimes,start:Date.parse(rangeRec.range_start_utc),end:Date.parse(rangeRec.range_end_utc),anchor:Date.parse(rangeRec.anchor_utc),rangeRequest:D.isRangeRequest(rangeRec)});
assert.deepEqual(recInitial.visible,times.slice(-40));
assert.equal(recInitial.cursor,times.at(-40));assert.equal(recInitial.canPlay,true);

// Long-range super-move study (AKE 92 days): range cap 120d, fapi pagination
// past the 1500-bar page limit, continuation/background validation headroom.
const akeReq=RS.request({market:'CRYPTO',symbol:'AKEUSDT.P',startDate:'2026-07-01',endDate:'2026-09-30'},now);
assert.equal(akeReq.end-akeReq.start,92*86400000);
assert.equal(RS.MAX_RANGE_DAYS,120);
assert.throws(()=>RS.request({market:'CRYPTO',symbol:'AKEUSDT.P',startDate:'2026-07-01',endDate:'2026-10-30'},now),/120/);
const pageCalls={};
const fakeFetcher=async url=>{
  const u=new URL(url),tf=u.searchParams.get('interval'),step={'30m':L,'4h':H,'1d':86400000}[tf];
  const from=Number(u.searchParams.get('startTime')),to=Number(u.searchParams.get('endTime')),limit=Number(u.searchParams.get('limit'));
  assert.ok(limit<=1500,'fapi page limit respected');
  pageCalls[tf]=(pageCalls[tf]||0)+1;
  const rows=[];for(let t=from;t<=to&&rows.length<limit;t+=step)rows.push([t,'100','102','99','101','10',t+step-1]);
  return {ok:true,headers:{get:()=>'application/json'},json:async()=>rows};
};
const akeData=await RS.load(akeReq,fakeFetcher);
assert.equal(akeData.high.candles.length,150+552);
assert.equal(akeData.low.candles.length,150+4416);
assert.equal(akeData.daily.candles.length,150+92);
assert.ok(pageCalls['30m']>=4,'30m paginated: '+pageCalls['30m']);
assert.ok(akeData.low.candles.every((c,i,a)=>!i||c.time===a[i-1].closeTime),'no gaps/dupes across pages');
const akeRec=await D.makeRangeRecord(akeReq,akeData,'AKE long range fixture',now);
assert.ok(akeRec.continuation.low.length>4000&&akeRec.continuation.low.length<=6000);
assert.ok(akeRec.background.bars.length>200&&akeRec.background.bars.length<=400);
assert.equal((await D.validateBackup({schema_version:'0.1.0',status:'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',records:[akeRec]},now)).length,1);
console.log('PASS: closed bars, strict time cutoff, future poison immunity, instrument gate, duplicate ID, stock conservative bound, gaps; import validation, duplicate, conflict, checksum, future rejection; range-request full-interval initial replay, blind anchor cap, timeline<=1 play reason; 92-day range cap/pagination/continuation');
})().catch(e=>{console.error(e);process.exit(1)});
