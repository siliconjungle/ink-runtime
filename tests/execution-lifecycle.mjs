import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionRecorder}from'../hosts/execution-lifecycle.mjs';

function fixture(preparation='prepared'){
 let now=0n;return createExecutionRecorder({scope:'actual-test-artifacts',preparation,clock:()=>++now});
}
function rest(recorder){
 recorder.region({id:'compute',role:'compute',uses:['input']},()=>7);
 recorder.region({id:'output',role:'output',uses:['input']},()=>true);
 recorder.region({id:'teardown',role:'teardown',release:['input']},()=>{});
}
test('complete async regions retain exact allocation identities and unknown sizes',async()=>{
 const recorder=fixture();
 const descriptor={domain:'host',bytes:null};
 await recorder.region({id:'setup',role:'setup',allocate:{input:descriptor}},async()=>{await Promise.resolve();return 1;});
 descriptor.bytes=0;rest(recorder);const result=recorder.finish();
 assert.equal(result.variant.resources.input.bytes,null);
 assert.equal(result.variant.steps[0].count,0);assert.equal(result.samples.length,4);
 assert.deepEqual(result.samples.map(x=>x.ns),['1','1','1','1']);
 assert.throws(()=>recorder.finish(),/closed/);
 result.variant.steps.length=0;assert.equal(result.samples.length,4);
});
test('failed calls and overlapping async phases cannot publish successful evidence',async()=>{
 const recorder=fixture();let release;
 const pending=recorder.region({id:'setup',role:'setup'},()=>new Promise(resolve=>{release=resolve;}));
 assert.throws(()=>recorder.region({id:'other',role:'output'},()=>{}),/active/);
 release();await pending;
 const failure=new Error('source failure');assert.throws(()=>recorder.region({id:'bad',role:'compute'},()=>{throw failure;}),error=>error===failure);
 assert.throws(()=>recorder.finish(),/failed/);
 const asyncFailure=fixture();await assert.rejects(asyncFailure.region({id:'setup',role:'setup'},async()=>{throw failure;}),error=>error===failure);
 assert.throws(()=>asyncFailure.finish(),/failed/);
});
test('leaks, unavailable inputs, reused owners and missing cold phases reject',()=>{
 const recorder=fixture();
 assert.throws(()=>recorder.region({id:'compute',role:'compute',uses:['missing']},()=>assert.fail()),/lifetime/);
 recorder.region({id:'setup',role:'setup',allocate:{input:{domain:'host',bytes:64}}},()=>{});
 assert.throws(()=>recorder.finish(),/leaked/);
 assert.throws(()=>recorder.region({id:'duplicate',role:'convert',allocate:{input:{domain:'host',bytes:64}}},()=>assert.fail()),/lifetime/);
 rest(recorder);assert.equal(recorder.finish().variant.resources.input.bytes,64);
 const cold=fixture('cold');cold.region({id:'setup',role:'setup',allocate:{input:{domain:'host',bytes:0}}},()=>{});rest(cold);
 assert.throws(()=>cold.finish(),/missing/);
});
test('cross-domain transfer is explicit and all owners must be released',()=>{
 const recorder=fixture();
 recorder.region({id:'setup',role:'setup',allocate:{input:{domain:'host',bytes:64}}},()=>{});
 assert.throws(()=>recorder.region({id:'bad',role:'compute',domain:'device',uses:['input']},()=>assert.fail()),/cross-domain/);
 recorder.region({id:'upload',role:'transfer',domain:'device',uses:['input'],allocate:{resident:{domain:'device',bytes:64}}},()=>{});
 recorder.region({id:'compute',role:'compute',domain:'device',uses:['resident']},()=>{});
 recorder.region({id:'output',role:'transfer',uses:['resident','input']},()=>{});
 recorder.region({id:'owned',role:'output',uses:['input']},()=>{});
 recorder.region({id:'release',role:'release',domain:'device',release:['resident']},()=>{});
 recorder.region({id:'teardown',role:'teardown',release:['input']},()=>{});
 assert.equal(recorder.finish().variant.resources.resident.bytes,64);
});

test('complete elapsed boundaries charge every gap instead of treating it as zero',()=>{
 const recorder=fixture();recorder.region({id:'setup',role:'setup',allocate:{input:{domain:'host',bytes:null}}},()=>{});rest(recorder);
 assert.throws(()=>recorder.finish({elapsedNs:3n}),/elapsed/);
 const result=recorder.finish({elapsedNs:10n});
 assert.equal(result.elapsed_ns,'10');assert.equal(result.samples.at(-1).ns,'6');
 assert.equal(result.samples.reduce((n,s)=>n+BigInt(s.ns),0n),10n);
});
