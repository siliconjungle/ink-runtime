import assert from 'node:assert/strict';
import {copyFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'ink-render-buffers-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(new URL('../hosts/application/web/assets.mjs',import.meta.url),join(dir,'assets.mjs'));
  const bindings=[{resource:'ReadOnlyStorage',source:'art'},{resource:'FloatTexture',source:'scene'}];
  const passes=[{bindings}];
  const frame={passes,fallback:{passes}};
  await writeFile(join(dir,'manifest.mjs'),'export default '+JSON.stringify({frame})+';');
  const {sourceWords,AssetStore,digest}=await import(pathToFileURL(join(dir,'assets.mjs')));
  const data=Uint8Array.of(0x12,0x34,0x56,0x78,0,0,0,0x80);
  const file={name:'art',kind:'buffer',size:data.length,sha256:await digest(data)};
  let requests=0;
  const store=new AssetStore({files:[file],load:()=>{requests++;return new Response(data);}});
  t.after(()=>store.close());
  return {sourceWords,data,store,AssetStore,file,requests:()=>requests};
}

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
