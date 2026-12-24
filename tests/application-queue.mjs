import {test} from 'node:test';
import assert from 'node:assert/strict';
import {drain,seedBuffers} from '../hosts/application/web/queue.mjs';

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
