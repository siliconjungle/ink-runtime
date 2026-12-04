import test from 'node:test';
import assert from 'node:assert/strict';
import {createDeviceExecutionRecorder} from '../hosts/device-execution-lifecycle.mjs';

async function fixture(change=()=>{}){
 let time=0n;const recorder=createDeviceExecutionRecorder({scope:'a'.repeat(64),clock:()=>time});
 const event=(kind,id,bytes,ns)=>({kind,id,owner:'session-1',bytes,ns:String(ns),region:ns<10?'open':ns<50?'run':'close'});
 const trace={schema:1,kind:'ink-device-allocations-v1',valid:true,closed:true,start_ns:'1',end_ns:'99',events:[event('allocate','device-1',32,5),event('allocate','device-2',16,25),event('release','device-2',16,30),event('allocate','device-3',8,35),event('release','device-3',8,40),event('release','device-1',32,80)]};
 time=2n;await recorder.region({id:'open',role:'setup'},()=>{time=10n});
 time=20n;await recorder.region({id:'run',role:'compute',domain:'device'},()=>{time=50n});
 time=60n;await recorder.region({id:'read',role:'output'},()=>{time=70n});
 time=75n;await recorder.region({id:'close',role:'teardown'},()=>{time=90n});
 time=100n;change(trace);return recorder.finish(trace);
}

test('device timeline prices every interval and preserves actual temporary overlap',async()=>{
 const record=await fixture();assert.equal(record.elapsed_ns,'100');assert.equal(record.samples.reduce((n,s)=>n+BigInt(s.ns),0n),100n);
 assert.equal(record.variant.resources['host-private'].bytes,null);
 let live=0,peak=0;const active=new Set();
 for(const step of record.variant.steps){
  for(const id of step.allocate){assert.equal(active.has(id),false);active.add(id);live+=record.variant.resources[id].domain==='device'?record.variant.resources[id].bytes:0;peak=Math.max(peak,live)}
  for(const id of step.release){assert.equal(active.has(id),true);active.delete(id);live-=record.variant.resources[id].domain==='device'?record.variant.resources[id].bytes:0}
 }
 assert.equal(peak,48,'temporaries do not all overlap');assert.equal(live,0);assert.equal(active.size,0);
});
test('invalid, incomplete, reordered, forged-owner or foreign-clock traces cannot become evidence',async()=>{
 for(const change of [t=>t.valid=false,t=>t.closed=false,t=>t.start_ns='101',t=>t.end_ns='101',t=>t.events.pop(),t=>t.events[2].owner='foreign',t=>t.events[2].bytes=8,t=>t.events[2].ns='1',t=>t.events[1].id='device-1',t=>t.events[0].region='run',t=>t.events[0].region=null])await assert.rejects(fixture(change));
});
test('requested body runs once and failure invalidates recording',async()=>{
 let calls=0;const recorder=createDeviceExecutionRecorder({scope:'test',clock:()=>0n});
 await assert.rejects(recorder.region({id:'setup',role:'setup'},()=>{calls++;throw Error('requested failure')}),/requested failure/);
 assert.equal(calls,1);assert.throws(()=>recorder.finish({}),/failed/);
});

test('quantized timestamps on region boundaries retain explicit allocation context',async()=>{
 const a=await fixture(t=>{t.events[0].ns='10';t.events[5].ns='90'}),b=await fixture();
 assert.deepEqual(a.variant,b.variant);
});
