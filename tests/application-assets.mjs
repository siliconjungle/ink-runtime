import assert from 'node:assert/strict';
import {copyFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

async function fixture(t,names=['art'],draw) {
  const dir=await mkdtemp(join(tmpdir(),'ink-render-buffers-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(new URL('../hosts/application/web/assets.mjs',import.meta.url),join(dir,'assets.mjs'));
  const bindings=names.map(source=>({resource:'ReadOnlyStorage',source}));
  const passes=[{bindings:[...bindings.slice(0,Math.max(1,names.length-1)),{resource:'FloatTexture',source:'scene'}]}];
  const frame={passes,fallback:{passes:[{bindings}]}};
  if(draw)frame.fallback.passes[0].draw=draw;
  await writeFile(join(dir,'manifest.mjs'),'export default '+JSON.stringify({frame})+';');
  const {sourceWords,AssetStore,digest}=await import(pathToFileURL(join(dir,'assets.mjs')));
  const data=Uint8Array.of(0x12,0x34,0x56,0x78,0,0,0,0x80);
  const file={name:'art',kind:'buffer',size:data.length,sha256:await digest(data)};
  let requests=0;
  const store=new AssetStore({files:[file],load:()=>{requests++;return new Response(data);}});
  t.after(()=>store.close());
  return {sourceWords,data,store,AssetStore,file,requests:()=>requests};
}

test('index streams and packets are loaded without consuming shader bindings',async t=>{
  const {sourceWords,data}=await fixture(t,['art'],{index16:'mesh',packed_count:'ranges'});
  const reads=[];
  const words=await sourceWords({
    async acquire(name,kind){assert.equal(kind,'buffer');reads.push(name);return data;},
    release(){},
  });
  assert.deepEqual(reads,['art','mesh','ranges']);
  assert.equal(words.ranges[0],0x78563412);
  assert.equal(words.mesh[1],0x80000000);
  assert.notEqual(words.ranges.buffer,words.mesh.buffer);
});

test('a cold private buffer uses its verified storage and leaves no evictable copy',async t=>{
  const {sourceWords,store,requests}=await fixture(t);
  const digest=crypto.subtle.digest;
  let backing;
  t.mock.method(crypto.subtle,'digest',function(algorithm,bytes){
    backing=bytes.buffer;
    return digest.call(this,algorithm,bytes);
  });
  const {art}=await sourceWords(store);
  assert.deepEqual(Array.from(art),[0x78563412,0x80000000]);
  if(new Uint8Array(new Uint32Array([1]).buffer)[0]===1)assert.equal(art.buffer,backing);
  assert.equal(requests(),1);
  assert.equal(store.retainedBytes,0);
  art[0]=0;
  const fresh=await store.acquire('art');
  assert.equal(fresh[0],0x12);
  assert.equal(requests(),2);
});

test('a cached or concurrent consumer never aliases a mutable renderer',async t=>{
  for(const order of ['cached','asset-first','renderer-first','two-renderers']){
    const {sourceWords,store,requests}=await fixture(t);
    if(order==='cached')await store.acquire('art');
    const asset=()=>store.acquire('art');
    const render=()=>sourceWords(store);
    const [a,b]=await (order==='two-renderers'?Promise.all([render(),render()]):
      order==='renderer-first'?Promise.all([render(),asset()]):
      Promise.all([asset(),render()]).then(([b,a])=>[a,b]));
    assert.equal(requests(),1,order);
    assert.equal(store.retainedBytes,0,order);
    const other=b.art??b;
    assert.notEqual(a.art.buffer,other.buffer,order);
    other[0]=0;
    assert.equal(a.art[0],0x78563412,order);
    a.art[1]=0;
    assert.equal(other.at(-1),b.art?0x80000000:0x80,order);
  }
});

test('injected byte views stay independent, including unsuitably aligned slices',async t=>{
  const {data,sourceWords}=await fixture(t);
  for(const start of [0,1,4]){
    const external=new Uint8Array(start+data.length+1);
    external.set(data,start);
    let releases=0;
    const store={acquire:()=>external.subarray(start,start+data.length),release:()=>releases++};
    const {art}=await sourceWords(store);
    external.fill(0);
    assert.deepEqual(Array.from(art),[0x78563412,0x80000000]);
    assert.equal(releases,1);
  }
});

test('failed verification releases the pending request so a valid retry can load',async t=>{
  const {data,store,sourceWords,requests}=await fixture(t);
  data[0]^=1;
  await assert.rejects(sourceWords(store),/Damaged asset/);
  assert.equal(store.retainedBytes,0);
  data[0]^=1;
  const {art}=await sourceWords(store);
  assert.equal(art[0],0x78563412);
  assert.equal(requests(),2);
});

test('a retired renderer read cannot evict its replacement',async t=>{
  const {sourceWords,data,AssetStore,file}=await fixture(t);
  let resume;
  const blocked=new Promise(resolve=>{resume=resolve;});
  let requests=0;
  const store=new AssetStore({files:[file],load:async()=>{
    if(++requests===1)await blocked;
    return new Response(data);
  }});
  t.after(()=>store.close());
  const renderer=sourceWords(store);
  store.release('art');
  const replacement=await store.acquire('art');
  resume();
  const {art}=await renderer;
  assert.notEqual(art.buffer,replacement.buffer);
  assert.equal(await store.acquire('art'),replacement);
  assert.equal(store.retainedBytes,data.length);
  assert.equal(requests,2);
});

// The final name is used only by the fallback. Large sizes are declarations
// only. Those requests are rejected or aborted before returning a response.
async function pendingBanks(t,sizes) {
  const names=sizes.map((_,i)=>'bank'+i);
  const {sourceWords,data,file,AssetStore}=await fixture(t,names);
  const files=names.map((name,i)=>({...file,name,size:sizes[i]}));
  const started=[],notify=[];
  const arrivals=names.map((_,i)=>new Promise(resolve=>{notify[i]=resolve;}));
  const store=new AssetStore({files,load:(_, {signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    notify[started.length]();
    started.push({finish:()=>resolve(new Response(data)),reject,signal});
  })});
  t.after(()=>store.close());
  return {store,names,started,arrivals,result:sourceWords(store)};
}

test('six verified reads refill independently and preserve binding order and private storage',async t=>{
  const {store,names,started,arrivals,result}=await pendingBanks(t,Array(8).fill(8));
  assert.equal(started.length,6);
  // Leave the first bank pending while two later completions open slots.
  started[5].finish();
  await arrivals[6];
  assert.equal(started.length,7);
  started[6].finish();
  await arrivals[7];
  for(let i=0;i<5;i++)started[i].finish();
  started[7].finish();
  const words=await result;
  assert.deepEqual(Object.keys(words),names);
  assert.equal(store.retainedBytes,0);
  words.bank0[0]=0;
  assert.equal(words.bank7[0],0x78563412);
});

test('32 MiB inclusive admission, first failure stops queued work and close aborts peers',async t=>{
  const mib=1024*1024;
  const {store,started,result}=await pendingBanks(t,[12*mib,20*mib,8]);
  assert.equal(started.length,2);
  started[1].reject(new Error('offline'));
  await assert.rejects(result,/offline/);
  store.close();
  assert.ok(started[0].signal.aborted);
  assert.equal(started.length,2);
});

test('an oversized bank waits for earlier reads and runs alone',async t=>{
  const {store,started,arrivals,result}=await pendingBanks(t,[8,32*1024*1024+4,8]);
  assert.equal(started.length,1);
  started[0].finish();
  await arrivals[1];
  assert.equal(started.length,2);
  store.close();
  await assert.rejects(result,{name:'AbortError'});
  assert.equal(started.length,2);
});
