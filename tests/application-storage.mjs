import assert from 'node:assert/strict';
import {copyFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const max=4*1024*1024;
async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'ink-app-store-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['platform','assets','gamepad','model-host']){
    const path=name+'.mjs';
    await copyFile(new URL('../hosts/application/web/'+path,import.meta.url),join(dir,path));
  }
  await writeFile(join(dir,'manifest.mjs'),
    'export default {id:"store",web_cpu:"javascript",timed:true,step:"tick"};');
  const {BrowserStorage}=await import(pathToFileURL(join(dir,'platform.mjs')));
  const records=new Map();
  const storage=new BrowserStorage();
  // Model the read and compare-and-replace operations. Run request success
  // before transaction completion, as IndexedDB does.
  storage.database=async()=>({
    transaction(name,mode){
      assert.equal(name,'records');
      const tx={objectStore:()=>({
        get(key){
          const request={result:structuredClone(records.get(key))};
          queueMicrotask(()=>{request.onsuccess?.();tx.oncomplete();});
          return request;
        },
        put(value,key){
          assert.equal(mode,'readwrite');
          records.set(key,structuredClone(value));
        }
      })};
      return tx;
    }
  });
  return {dir,records,storage};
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
