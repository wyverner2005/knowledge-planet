const assert=require('node:assert/strict'),D=require('../dynamic-pattern-capture.js');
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
assert.ok(r.frozen.low.every(b=>b.closeTime<=anchor)&&r.continuation.low.every(b=>b.closeTime>anchor));
assert.equal(r.feedback.review_timing,'POST_OUTCOME');assert.equal(r.capture_id,(await D.makeRecord(meta,high,low,anchor,start,end,'BREAKOUT','other')).capture_id);
assert.notEqual(r.capture_id,(await D.makeRecord(meta,high,low,anchor,start,end,'RETEST','other')).capture_id);
const stock=bars(80,3600000).map(({closeTime,...b})=>b);stock[2].volume=0;const s=D.normalize({candles:stock},'1h','TW',now);
assert.equal(s.length,78);assert.equal(s[0].actualCloseTime,null);assert.equal(s[0].closeTime,stock[1].time);assert.ok(!s.some(b=>b.time===stock.at(-1).time));
assert.throws(()=>D.normalize({candles:[...bars(4,H).slice(0,2),bars(4,H).at(-1)]},'4h','CRYPTO',now));
console.log('PASS: closed bars, strict time cutoff, future poison immunity, instrument gate, duplicate ID, stock conservative bound, gaps');
})().catch(e=>{console.error(e);process.exit(1)});
