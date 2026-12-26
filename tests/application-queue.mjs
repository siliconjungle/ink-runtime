import {test} from 'node:test';
import assert from 'node:assert/strict';
import {drain,seedBuffers,submissionWindow} from '../hosts/application/web/queue.mjs';

test('backpressure retires only the oldest submitted draw',async t=>{
  const events=[],pokes=[];
  const queue={
    submit(commands){pokes.push(commands);},
    onSubmittedWorkDone(){return new Promise((ok,fail)=>events.push({ok,fail}));}
  };
  const timers=new Set();
  t.mock.method(globalThis,'setTimeout',(fn,ms)=>{assert.equal(ms,2);timers.add(fn);return fn;});
  t.mock.method(globalThis,'clearTimeout',fn=>timers.delete(fn));
  const window=submissionWindow(queue,()=>false);
  assert.equal(window.busy,false);
  window.submitted();
  assert.equal(window.full,false);
  window.submitted();
  assert.equal(window.full,true);
  assert.throws(()=>window.submitted(),/window exceeded/);
  assert.equal(timers.size,0);
  let ready=false;
  const first=window.acquire().then(()=>{ready=true;});
  assert.equal(timers.size,1);
  for(const tick of timers)tick();
  await Promise.resolve();
  assert.deepEqual(pokes,[[]]);
  assert.equal(ready,false);
  assert.equal(events.length,2);
  events[0].ok();
  await first;
  assert.equal(window.full,false);
  assert.equal(window.busy,true);
  assert.equal(timers.size,0);
  window.submitted();
  assert.equal(window.full,true);
  events[1].ok();
  await Promise.resolve();
  await window.acquire();
  assert.equal(window.busy,true);
  assert.equal(events.length,3);
  assert.equal(timers.size,0);
  events[2].ok();
  await Promise.resolve();
  window.reset();
  assert.equal(window.busy,false);
});

test('the first rejected completion survives later submissions and explicit flush',async()=>{
  let submitted=0;
  const queue={onSubmittedWorkDone(){
    return submitted++===0?Promise.reject(Error('lost fence')):Promise.resolve();
  }};
  const window=submissionWindow(queue,()=>false);
  window.submitted();
  window.submitted();
  await Promise.resolve();
  await assert.rejects(window.acquire(),/lost fence/);
  assert.throws(()=>window.reset(),/lost fence/);
});

// Exercise timing deterministically. No timers or device handles escape a test.
function fake(t) {
  let complete, fail, closed=false;
  const original=new Promise((ok,no)=>{complete=ok;fail=no;});
  const actions=[];
  const pending=new Set();
  t.mock.method(globalThis,'setTimeout',(f,ms)=>{
    assert.equal(ms,2);pending.add(f);return f;
  });
  t.mock.method(globalThis,'clearTimeout',f=>{pending.delete(f);});
  const queue={
    submit(work){actions.push(work);},
    onSubmittedWorkDone(){return original;}
  };
  const wait=()=>drain(queue,()=>closed);
  function tick(){for(const job of [...pending]){pending.delete(job);job();}}
  return {actions,wait,complete,fail,tick,queue,close:()=>{closed=true;},pending};
}

test('a fast completion cancels the empty submission',async t=>{
  const x=fake(t),done=x.wait();
  x.complete();await done;
  assert.equal(x.pending.size,0);x.tick();
  assert.deepEqual(x.actions,[]);
});
test('one empty submission never retires a slow frame',async t=>{
  const x=fake(t);
  let retired=false;
  const done=x.wait().then(()=>{retired=true;});
  x.tick();x.tick();await Promise.resolve();
  assert.equal(retired,false);
  assert.deepEqual(x.actions,[[]]);
  x.complete();await done;
  assert.equal(retired,true);
});
test('closed queues receive no work and the original failure propagates',async t=>{
  const x=fake(t),done=x.wait();
  x.close();x.tick();x.fail(Error('device lost'));
  await assert.rejects(done,/device lost/);
  assert.deepEqual(x.actions,[]);assert.equal(x.pending.size,0);
});
test('a failed empty submission cannot resolve the original fence',async t=>{
  const x=fake(t),done=x.wait();
  x.queue.submit=()=>{throw Error('closed');};
  x.tick();x.fail(Error('real failure'));
  await assert.rejects(done,/real failure/);
});

test('initial uploads span buffers and partial windows without changing any words',async()=>{
  let pending=0,peak=0;
  const writes=[],fences=[];
  const queue={
    writeBuffer(out,offset,data){
      pending+=data.length;
      peak=Math.max(peak,pending);
      writes.push([out,offset,[...data]]);
    },
    async onSubmittedWorkDone(){fences.push(pending);pending=0;}
  };
  const a=Uint32Array.of(9,0x80000000,42).subarray(1);
  const b=Uint32Array.of(0,0xffffffff,3,4,5,6,7,8);
  await seedBuffers(queue,{a:1,b:2},{a,b},()=>false,4);
  assert.equal(peak,4);
  assert.deepEqual(fences,[4,4]);
  assert.deepEqual(writes,[
    [1,0,[0x80000000,42]], [2,0,[0,0xffffffff]],
    [2,8,[3,4,5,6]], [2,24,[7,8]]
  ]);
});

test('a failed queue fence stops initialization before more uploads',async()=>{
  let writes=0;
  const queue={
    writeBuffer(){writes++;},
    async onSubmittedWorkDone(){throw Error('lost on upload');}
  };
  const words={a:Uint32Array.of(1,2,3,4)};
  await assert.rejects(seedBuffers(queue,{a:1},words,()=>false,2),/lost on upload/);
  assert.equal(writes,1);
  await assert.rejects(seedBuffers(queue,{a:1},words,()=>true,1),/Closed renderer/);
  await assert.rejects(seedBuffers(queue,{a:1},words,()=>false,0),RangeError);
  assert.equal(writes,1);
});
