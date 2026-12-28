import assert from 'node:assert/strict';
import {copyFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const max=4*1024*1024;
async function fixture(t,guarded_storage) {
  const dir=await mkdtemp(join(tmpdir(),'ink-app-store-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['platform','assets','gamepad','model-host']){
    const path=name+'.mjs';
    await copyFile(new URL('../hosts/application/web/'+path,import.meta.url),join(dir,path));
  }
  await writeFile(join(dir,'manifest.mjs'),
    'export default '+JSON.stringify({id:'store',web_cpu:'javascript',timed:true,step:'tick',guarded_storage})+';');
  const {BrowserStorage}=await import(pathToFileURL(join(dir,'platform.mjs')));
  const records=new Map();
  const hooks={};
  // Model the read and compare-and-replace operations. Run request success
  // before transaction completion, as IndexedDB does.
  const database=async()=>({
    transaction(name,mode){
      assert.equal(name,'records');
      let commit;
      const tx={objectStore:()=>({
        openCursor(key){
          const request={};
          queueMicrotask(()=>{
            if(mode==='readwrite')hooks.beforeWrite?.();
            request.result=records.has(key)?{value:structuredClone(records.get(key))}:null;
            request.onsuccess();
            if(commit&&hooks.abort){tx.onabort();return;}
            commit?.();
            tx.oncomplete();
          });
          return request;
        },
        get(key){
          const request={result:structuredClone(records.get(key))};
          queueMicrotask(()=>{request.onsuccess?.();commit?.();tx.oncomplete();});
          return request;
        },
        put(value,key){
          assert.equal(mode,'readwrite');
          commit=()=>records.set(key,structuredClone(value));
        }
      })};
      return tx;
    }
  });
  const session=()=>Object.assign(new BrowserStorage(),{database});
  return {dir,records,storage:session(),session,hooks};
}

test('full-size record round trip, failed replacements and recovery',async t=>{
  const {records,storage}=await fixture(t);
  const full=new Uint8Array(max).fill(255);
  full[0]=0;
  await storage.store('world',full);
  await assert.rejects(storage.store('world',new Uint8Array(max+1)),/4194304/);
  for(const value of [-1,256,1.5])await assert.rejects(storage.store('world',[value]));
  assert.deepEqual(await storage.load('world'),{bytes:full,recovered:false});
  await storage.store('world',[7]);
  assert.deepEqual(await storage.load('world',{previous:true}),{bytes:full,recovered:true});
  records.get('world').current.bytes[0]^=1;
  assert.deepEqual(await storage.load('world'),{bytes:full,recovered:true});
  records.get('world').previous.bytes[max-1]^=1;
  await assert.rejects(storage.load('world'),/No valid storage generation/);
});

test('previous 2 MiB record remains recoverable across a larger replacement',async t=>{
  const {records,storage}=await fixture(t);
  const previous=new Uint8Array(2*1024*1024).fill(19);
  await storage.store('map',previous);
  await storage.store('map',new Uint8Array(max).fill(47));
  assert.deepEqual(await storage.load('map',{previous:true}),{bytes:previous,recovered:true});
  records.get('map').current.bytes[max-1]^=1;
  assert.deepEqual(await storage.load('map'),{bytes:previous,recovered:true});
});

test('JS application step admits a complete record with its timed event envelope',async t=>{
  const {dir}=await fixture(t);
  await writeFile(join(dir,'model.mjs'),`
    export function createState(){
      return {outbox:[],bind(name,{inputLimits}){
        if(name!=="tick")throw Error("wrong action");
        return input=>{
          const cells=value=>1+(value && typeof value==="object" ?
            Array.isArray(value)&&typeof value[0]==="number" ? value.length :
              Object.values(value).reduce((sum,x)=>sum+cells(x),0) : 0);
          if(cells(input)>inputLimits.nodes)throw Error("input limit");
          return {committed:true,events:[],version:1,result:{commands:[],present:false}};
        };
      }};
    }
  `);
  const {createModel}=await import(pathToFileURL(join(dir,'model-host.mjs')));
  const model=await createModel();
  t.after(()=>model.close());
  const event={type:'Completion',value:{token:1,result:{Ok:new Array(max).fill(255)}}};
  const input={sequence:0,dt:0,events:[event]};
  assert.equal((await model.step(input)).version,'1');
  // The host drains large completions one at a time. Keep a finite bound.
  await assert.rejects(model.step({...input,sequence:1,events:[event,event]}),/input limit/);
});

const missing={message:'Storage key not found'};
const stale={message:'stale checkpoint'};
test('guarded first save and two verified writers have one winner',async t=>{
  const {records,storage:a,session}=await fixture(t,['run']);
  const b=session();
  await assert.rejects(a.store('run',[0]),stale);
  await assert.rejects(a.load('run'),missing);
  await assert.rejects(b.load('run'),missing);
  const result=await Promise.allSettled([a.store('run',[1]),b.store('run',[2])]);
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  const loser=result.find(r=>r.status==='rejected');
  assert.equal(loser.reason.message,stale.message);
  const first=result[0].status==='fulfilled'?1:2;
  assert.deepEqual(records.get('run').current.bytes,Uint8Array.of(first));
  assert.equal(records.get('run').previous,null);
  assert.deepEqual(await a.load('run'),await b.load('run'));
  await a.store('run',[3]);
  await a.store('run',[4]);
  const saved=structuredClone(records.get('run'));
  await assert.rejects(b.store('run',[5]),stale);
  await assert.rejects(b.store('run',[6]),stale);
  assert.deepEqual(records.get('run'),saved);
  assert.deepEqual((await b.load('run')).bytes,Uint8Array.of(4));
  await b.store('run',[7]);
  assert.deepEqual((await a.load('run')).bytes,Uint8Array.of(7));
  await a.store('settings',[1]);
  await b.store('settings',[2]);
  assert.deepEqual((await a.load('settings')).bytes,Uint8Array.of(2));
});

test('guarded transaction detects a racing write and advances only after commit',async t=>{
  const {records,storage,hooks}=await fixture(t,['run']);
  await assert.rejects(storage.load('run'),missing);
  hooks.abort=true;
  await assert.rejects(storage.store('run',[1]),/Store aborted/);
  assert(!records.has('run'));
  hooks.abort=false;
  await storage.store('run',[2]);
  let writes=0;
  hooks.beforeWrite=()=>{writes++;records.get('run').revision='another-writer';};
  await assert.rejects(storage.store('run',[3]),stale);
  assert.equal(writes,1);
  assert.equal(records.get('run').revision,'another-writer');
  assert.deepEqual(records.get('run').current.bytes,Uint8Array.of(2));
  hooks.beforeWrite=null;
  await assert.rejects(storage.store('run',[4]),stale);
});

test('guarded legacy reads, damaged fallback and concurrent repair',async t=>{
  const {records,storage:a,session,hooks}=await fixture(t,['run']);
  const b=session();
  await a.store('legacy',[1]);
  await a.store('other',[2]);
  const original=records.get('legacy'),changed=records.get('other');
  delete original.revision;
  delete changed.revision;
  records.set('run',original);
  assert.deepEqual((await a.load('run')).bytes,Uint8Array.of(1));
  hooks.beforeWrite=()=>records.set('run',changed);
  await assert.rejects(a.store('run',[9]),stale);
  hooks.beforeWrite=null;
  assert.deepEqual((await a.load('run')).bytes,Uint8Array.of(2));
  await a.store('run',[3]);
  const torn=records.get('run');
  torn.current.bytes[0]^=1;
  await assert.rejects(a.store('run',[4]),stale);
  const recovered={bytes:Uint8Array.of(2),recovered:true};
  assert.deepEqual(await a.load('run'),recovered);
  assert.deepEqual(await b.load('run'),recovered);
  await a.store('run',[5]);
  await assert.rejects(b.store('run',[6]),stale);
  assert.deepEqual(await b.load('run'),{bytes:Uint8Array.of(5),recovered:false});
  assert.deepEqual(await b.load('run',{previous:true}),recovered);
  await assert.rejects(b.store('run',[7]),stale);
});

test('guarded corruption never grants first-write permission',async t=>{
  const {storage,records}=await fixture(t,['run']);
  await storage.store('plain',[1]);
  const invalidRevision={...records.get('plain'),revision:{}};
  for(const bad of [null,undefined,{},invalidRevision,{current:{bytes:Uint8Array.of(4),hash:'bad'}}]){
    records.delete('run');
    await assert.rejects(storage.load('run'),missing);
    records.set('run',bad);
    await assert.rejects(storage.store('run',[1]),stale);
    await assert.rejects(storage.load('run'),/No valid storage generation/);
    records.delete('run');
    await assert.rejects(storage.store('run',[2]),stale);
    assert(!records.has('run'));
  }
});
