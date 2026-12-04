import {copySharedHostAssets} from './shared-host-assets.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,copyFile,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const u32={kind:'u32'},i32={kind:'i32'},u64={kind:'u64'},bool={kind:'bool'},f32={kind:'f32'};
const list=element=>({kind:'list',element});
const specs=[
 ['increment',[list(u32)],list(u32)], ['negative',[list(i32)],list(bool)],
 ['count',[list(bool)],u64], ['wide',[list(u64)],list(u64)],
 ['identity',[list(u32)],list(u32)], ['signed',[list(i32)],list(i32)],
 ['floatIdentity',[list(f32)],list(f32)],
 ['wideIdentity',[list(u64)],list(u64)], ['wideNested',[list(list(u64))],list(list(u64))],
 ['stepRecord',[{kind:'record',fields:[{name:'step',type:u32}]}],u32],
];
const functions=specs.map(([name,params,result],index)=>({index,name,params:params.map(type=>({type})),result,shader:null}));
const implementation={core_sha256:'c'.repeat(64),cpu_rust_sha256:'d'.repeat(64),javascript_sha256:'e'.repeat(64),runtime_host_sha256:'f'.repeat(64),gpu_implementation_sha256:'a'.repeat(64)};
const {pipelineCallContext}=await import('../hosts/backend-selection.mjs');
const widths=t=>t.kind==='list'?widths(t.element):t.kind==='record'?t.fields.reduce((n,f)=>n+widths(f.type),0):t.kind==='u64'?2:1;
const measuredScopes=new Map();
for(const name of ['increment','identity','floatIdentity','stepRecord']){
 const f=functions.find(f=>f.name===name);
 for(const gpu of [false,true]){
  const p={constants:f.params.map(p=>({type:p.type,count:1,byteLength:widths(p.type)*4})),inputs:new Map(),steps:[{id:'result',f,args:f.params.map((_,index)=>({kind:'constant',index})),count:gpu?1:null}],ids:new Map([['result',0]]),outputs:['result'],feedback:new Map(),iterations:1};
  measuredScopes.set(name+gpu,(await pipelineCallContext(implementation,p,[1])).scope);
 }
}
const savedProfile=(name,backend='javascript')=>{
 const scope=measuredScopes.get(name+(backend==='gpu'));
 assert.equal(typeof scope,'string');
 const domains={input_elements:[0,1_000_000],input_bytes:[0,8_000_000],dispatches:[0,100],iterations:[1,1]};
 if(backend==='gpu')domains.output_capacity_elements=[0,1_000_000];
 return {schema:1,target_key:'test',models:{[scope]:{boundary:'captured-owned',domains,backends:{cpu:{intercept_ns:1000,terms:{}},[backend]:{intercept_ns:10,terms:{}}}}}};
};


async function fixture(run,options={}) {
 const dir=await mkdtemp(join(tmpdir(),'ink-lean-runtime-'));
 await copySharedHostAssets(dir);
 const abiFile=join(dir,"ink-abi.mjs");await writeFile(abiFile,(await readFile(abiFile,"utf8")).replace("export function pack(","function packImpl(")+"\nexport let packCalls=0;export function pack(...args){packCalls++;return packImpl(...args);}");
 for(const name of ['ink-compute.mjs','backend-selection.mjs','prepared-wasm.mjs','complete-session.mjs','pipeline-contract.mjs'])await copyFile(new URL(`../hosts/${name}`,import.meta.url),join(dir,name));
 await writeFile(join(dir,'ink-device.mjs'),"export const dispatchCount=p=>p.steps.length;export const createDevice=()=>({close(){},prepare(){throw Error('GPU unavailable')},run(){throw Error('GPU unavailable')},capture(p){const outputs=p.outputs.slice();return {setup:{upload_bytes:4},run(){return {values:Object.fromEntries(outputs.map(id=>[id,[7]])),counters:{upload_bytes:0}}},close(){}}}});");
 await writeFile(join(dir,'program.mjs'),`export const metadata={functions:[]};export const functions={
  increment:xs=>Array.from(xs,x=>(x+1)>>>0),negative:xs=>Array.from(xs,x=>x<0),count:xs=>BigInt(xs.length),
  wide:xs=>Array.from(xs,x=>BigInt.asUintN(64,x+1n)),identity:xs=>xs,
  signed:xs=>Array.from(xs,x=>(x+1)|0),floatIdentity:xs=>xs,wideIdentity:xs=>xs,wideNested:xs=>xs,stepRecord:r=>r.step
 };`);
 const oldFetch=globalThis.fetch,oldInstantiate=WebAssembly.instantiate;
 let cpuCalls=0,wasmLoads=0;
 const memory=new WebAssembly.Memory({initial:1});let top=0;
 const exports={memory,ink_compute_reset(){top=0},ink_alloc(count,align){top=Math.ceil(top/align)*align;const ptr=top;top+=count*4;return ptr},ink_compute_call(index,ptrs,lengths,hp,hc){
  cpuCalls++;const view=new DataView(memory.buffer),ptr=view.getUint32(ptrs,true),len=view.getUint32(lengths,true),xs=Array.from(new Uint32Array(memory.buffer,ptr,len));
  assert.ok([0,4,6,7,9].includes(index),'mock CPU handles increment and flat identities');const words=index===0?xs.map(x=>(x+1)>>>0):xs,out=exports.ink_alloc(words.length,4);new Uint32Array(memory.buffer,out,words.length).set(words);view.setUint32(hp,out,true);view.setUint32(hc,words.length,true);
 }};
 const manifestFunctions=options.gpu?functions.map(f=>f.name==='increment'?{...f,shader:'mock.wgsl',lengths:[0]}:f):functions;
 globalThis.fetch=async url=>String(url).endsWith('manifest.json')?{json:async()=>({schema:2,...implementation,gpu_implementation_sha256:options.gpuImplementationSha256===undefined?'a'.repeat(64):options.gpuImplementationSha256,functions:manifestFunctions})}:{arrayBuffer:async()=>new ArrayBuffer(0)};
 WebAssembly.instantiate=async(...args)=>{if(args[0]?.byteLength)return oldInstantiate(...args);wasmLoads++;return {instance:{exports}}};
 try {
  const {loadInk}=await import(pathToFileURL(join(dir,'ink-compute.mjs')));
  const runtime=await loadInk(pathToFileURL(`${dir}/`),{gpu:false,backend:'javascript',...options});
  const codec=await import(pathToFileURL(abiFile));
  await run(runtime,()=>cpuCalls,()=>wasmLoads,()=>codec.packCalls,options=>loadInk(pathToFileURL(`${dir}/`),{gpu:false,backend:'auto',...options}));
 }finally{globalThis.fetch=oldFetch;WebAssembly.instantiate=oldInstantiate;await rm(dir,{recursive:true,force:true});}
}

test('bound trusted JS calls preserve wrapping, signed, Bool, U64 and F32 outputs without CPU transport',async()=>fixture(async(runtime,cpuCalls,wasmLoads)=>{
 const xs=new Uint32Array([0,4294967295,2147483648]);const before=xs.slice();
 assert.deepEqual((await runtime.call('increment',[xs])).value,[1,0,2147483649]);assert.deepEqual(xs,before);
 assert.deepEqual((await runtime.call('signed',[[-2147483648,2147483647,-1]])).value,[-2147483647,-2147483648,0]);
 assert.deepEqual((await runtime.call('negative',[[-1,0,2147483647]])).value,[true,false,false]);
 assert.equal((await runtime.call('count',[[true,false]])).value,2);
 assert.deepEqual((await runtime.call('wide',[[0n,18446744073709551615n,9007199254740991n]])).value,[1,0,'9007199254740992']);
 const wideTyped=new BigUint64Array([1n,18446744073709551615n]);
 assert.deepEqual((await runtime.call('wideIdentity',[wideTyped])).value,[1,'18446744073709551615']);
 assert.deepEqual((await runtime.call('wideNested',[[wideTyped]])).value,[[1,'18446744073709551615']]);
 assert.deepEqual(wideTyped,new BigUint64Array([1n,18446744073709551615n]));
 const floats=[-0,1.5,{F32Bits:2143289344}];assert.strictEqual((await runtime.call('floatIdentity',[floats])).value,floats);
 assert.strictEqual((await runtime.call('identity',[xs])).value,xs,'native identity borrows stable caller values');
 assert.equal(cpuCalls(),0);
 assert.equal(wasmLoads(),0,'explicit JS never loads or instantiates the fallback');
 await runtime.close();await assert.rejects(runtime.call('increment',[xs]),/closed/);
}));

test('JS pipeline composes native Bool/list/U64 values and feedback, matching literal references',async()=>fixture(async runtime=>{
 const xs=[-1,0,-2147483648,2147483647];
 const r=await runtime.pipeline({steps:[{id:'flags',call:'negative',args:[xs]},{id:'count',call:'count',args:[{step:'flags'}]}],outputs:['flags','count']});
 assert.deepEqual(r.values,{flags:xs.map(x=>x<0),count:xs.length});
 const initial=new Uint32Array([4294967295,1]);
 const iterated=await runtime.pipeline({inputs:{xs:initial},steps:[{id:'next',call:'increment',args:[{input:'xs'}]}],feedback:{xs:'next'},iterations:3,outputs:['next']});
 assert.deepEqual(iterated.values.next,Array.from(initial,x=>(x+3)>>>0));assert.deepEqual(initial,new Uint32Array([4294967295,1]));
 await assert.rejects(runtime.pipeline({steps:[{id:'bad',call:'count',args:[{step:'missing'}]}]}),/earlier step/);
}));

test('packed CPU remains available and profile-free auto retains equivalent CPU results',async()=>fixture(async(runtime,cpuCalls)=>{
 const xs=[4294967295,7];
 assert.deepEqual((await runtime.call('increment',[xs],{backend:'cpu'})).value,[0,8]);
 const typed=new Uint32Array([4294967295,3]);
 typed[Symbol.iterator]=()=>{throw Error('typed ABI snapshots must not iterate each word')};
 const pending=runtime.call('increment',[typed],{backend:'cpu'});typed[0]=7;
 assert.deepEqual((await pending).value,[0,4],'packed CPU inputs snapshot once at submission');
 const noEnumeration=new Proxy(new Uint32Array([4294967295,3]),{
  ownKeys(){throw Error('transport must not enumerate typed-array elements')},
  get(target,key){const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;},
 });
 assert.deepEqual((await runtime.call('increment',[noEnumeration],{backend:'cpu'})).value,[0,4]);
 const pipeline=await runtime.pipeline({steps:[{id:'out',call:'increment',args:[noEnumeration]}],outputs:['out']},{backend:'cpu'});
 assert.deepEqual(pipeline.values.out,[0,4]);
 const r=await runtime.call('increment',[xs],{backend:'auto'});assert.deepEqual(r.value,[0,8]);assert.ok(cpuCalls()>1);
 await assert.rejects(runtime.call('increment',[xs],{backend:'invalid'}),/backend/);
}));

test('scalar host binds native JS and lazily retains its Wasm fallback',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ink-lean-scalar-'));
 await copySharedHostAssets(dir);
 for(const name of ['ink-gpu.mjs','backend-selection.mjs','pipeline-contract.mjs'])await copyFile(new URL(`../hosts/${name}`,import.meta.url),join(dir,name));
 await writeFile(join(dir,'ink-device.mjs'),"export const dispatchCount=p=>p.steps.length;export const createDevice=()=>({close(){}});");
 await writeFile(join(dir,'program.mjs'),"export const metadata={functions:[]};export const functions={advance:(x,y)=>(x+y)>>>0,total:xs=>{let n=0;for(const x of xs)n=(n+x)>>>0;return n}};");
 const manifest={schema:1,backend:'webgpu-wgpu-v1',functions:[{index:0,name:'advance',params:[{type:'u32'},{type:'u32'}],result:'u32'},{index:1,name:'total',params:[{type:'list_u32'}],result:'u32'}]};
 const oldFetch=globalThis.fetch,oldInstantiate=WebAssembly.instantiate;
 let wasmLoads=0;
 globalThis.fetch=async url=>({ok:true,json:async()=>manifest,arrayBuffer:async()=>new ArrayBuffer(0)});
 WebAssembly.instantiate=async(...args)=>{if(args[0]?.byteLength)return oldInstantiate(...args);wasmLoads++;return {instance:{exports:{__heap_base:{value:0},ink_compute_reset(){},lang_fn_advance:(x,y)=>(x+y)|0}}};};
 try {
  const {loadInk}=await import(pathToFileURL(join(dir,'ink-gpu.mjs')));
  const runtime=await loadInk(pathToFileURL(`${dir}/`),{gpu:false,backend:'javascript'});
  assert.equal((await runtime.run('advance',[4294967295,2])).value,1);
  assert.equal((await runtime.run('total',[new Uint32Array([4294967295,2])])).value,1);
  assert.equal(wasmLoads,0);
  assert.equal((await runtime.run('advance',[4294967295,2],'cpu')).value,1);
  assert.equal(wasmLoads,1);
  await runtime.close();await assert.rejects(runtime.run('advance',[1,2]),/closed/);
 }finally{globalThis.fetch=oldFetch;WebAssembly.instantiate=oldInstantiate;await rm(dir,{recursive:true,force:true});}
});

test('saved adaptive JS selection performs exactly one call and never loads Wasm',async()=>{
 const profile=savedProfile('increment');
 await fixture(async(runtime,cpuCalls,wasmLoads)=>{
  for(let i=0;i<40;i++)assert.deepEqual((await runtime.call('increment',[new Uint32Array([4294967295,3])])).value,[0,4]);
  assert.equal(cpuCalls(),0);assert.equal(wasmLoads(),0);
 },{backend:'auto',policy:'adaptive',targetKey:'test',costProfile:profile});
});
test('static JS auto setting bypasses packed ingress and all profiling',async()=>{
 await fixture(async(runtime,cpuCalls,wasmLoads)=>{
  const xs=new Uint32Array([4294967295,3]);xs.slice=()=>{throw Error('static JS must not pack inputs')};
  assert.deepEqual((await runtime.call('increment',[xs])).value,[0,4]);assert.equal(cpuCalls(),0);assert.equal(wasmLoads(),0);
 },{backend:'auto',policy:'static',staticBackend:'javascript'});
});

test('prepared GPU output selection captures caller plan before queued preparation',async()=>{
 await fixture(async runtime=>{
  const outputs=['out'];const pending=runtime.prepareGpuPipeline({steps:[{id:'out',call:'increment',args:[[6]]}],outputs});
  outputs[0]='changed';outputs.length=0;const prepared=await pending;
  assert.deepEqual((await prepared.run()).value,[7]);
  outputs.push('other');assert.deepEqual((await prepared.run()).values,{out:[7]});
  await prepared.close();
 },{gpu:true});
});

test('adaptive JS reuses its private U32 capture and retains packed-host owned Array outputs',async()=>{
 const profile=savedProfile('identity');
 await fixture(async(runtime,cpuCalls,wasmLoads)=>{
  const xs=Uint32Array.of(0,4294967295);const pending=runtime.call('identity',[xs]);xs.fill(99);
  const a=(await pending).value;assert.ok(Array.isArray(a));assert.deepEqual(a,[0,4294967295]);
  await runtime.call('identity',[Uint32Array.of(7)]);assert.deepEqual(a,[0,4294967295]);
  a[0]=8;assert.deepEqual((await runtime.call('identity',[Uint32Array.of(0,4294967295)])).value,[0,4294967295]);
  assert.equal(cpuCalls(),0);assert.equal(wasmLoads(),0);await runtime.close();assert.deepEqual(a,[8,4294967295]);
 },{backend:'auto',policy:'adaptive',targetKey:'test',costProfile:profile});
});

test('adaptive native float capture precedes the queue and JS never packs transport',async()=>fixture(async(runtime,cpuCalls,wasmLoads,packCalls)=>{
 const values=[1/3,-0,{F32Bits:0x7fc12345}];
 const pending=runtime.call('floatIdentity',[values]);values[0]=99;values[2].F32Bits=0;
 const result=await pending;assert.equal(result.backend,'javascript');
 assert.deepEqual(result.value,[Math.fround(1/3),-0,{F32Bits:0x7fc12345}]);
 assert.equal(packCalls(),0);assert.equal(cpuCalls(),0);assert.equal(wasmLoads(),0);
},{backend:'auto',targetKey:'test',costProfile:savedProfile('floatIdentity')}));

test('selected CPU materializes the captured float snapshot exactly once',async()=>fixture(async(runtime,cpuCalls,wasmLoads,packCalls)=>{
 const values=[1/3,-0,{F32Bits:0xff812345}];
 const pending=runtime.call('floatIdentity',[values]);values.fill(99);
 const result=await pending;assert.equal(result.backend,'cpu');
 assert.deepEqual(result.value,[Math.fround(1/3),-0,{F32Bits:0xff812345}]);
 assert.equal(packCalls(),1);assert.equal(cpuCalls(),1);assert.equal(wasmLoads(),1);
},{backend:'auto',targetKey:'test',costProfile:savedProfile('floatIdentity','cpu')}));

test('reusable owned calls keep fresh detached results and lazily retain CPU words',async()=>fixture(async(runtime,cpuCalls,wasmLoads,packCalls)=>{
 let reads=0;const values=[{get F32Bits(){reads++;return 0x80000000;}},{F32Bits:0x7fc12345}];
 const prepared=runtime.prepareCall('floatIdentity',[values]);values[1].F32Bits=0;
 assert.equal(reads,1);assert.equal(packCalls(),0);
 const a=(await prepared.run({backend:'javascript'})).value;
 assert.deepEqual(a,[-0,{F32Bits:0x7fc12345}]);a[0]=99;a[1].F32Bits=0;
 const b=(await prepared.run({backend:'javascript'})).value;assert.deepEqual(b,[-0,{F32Bits:0x7fc12345}]);
 const c=(await prepared.run({backend:'cpu'})).value;c[1].F32Bits=0;
 assert.deepEqual((await prepared.run({backend:'cpu'})).value,[-0,{F32Bits:0x7fc12345}]);
 assert.equal(reads,1);assert.equal(packCalls(),1);assert.equal(cpuCalls(),2);assert.equal(wasmLoads(),1);
 const accepted=prepared.run({backend:'javascript'}),closing=prepared.close();
 await assert.rejects(prepared.run(),/closed/);assert.deepEqual((await accepted).value,b);await closing;
 const other=runtime.prepareCall('increment',[[1]]);await runtime.close();await assert.rejects(other.run(),/closed/);await other.close();
},{backend:'auto'}));

test('GPU failure packs from the owned capture and CPU fallback runs once',async()=>fixture(async(runtime,cpuCalls,wasmLoads,packCalls)=>{
 const values=[4294967295,3],pending=runtime.call('increment',[values]);values.fill(0);
 const result=await pending;assert.equal(result.backend,'cpu');assert.match(result.reason,/gpu fallback/);
 assert.deepEqual(result.value,[0,4]);assert.equal(cpuCalls(),1);assert.equal(wasmLoads(),1);assert.equal(packCalls(),0,'owned U32 capture doubles as CPU transport');
},{backend:'auto',gpu:true,targetKey:'test',costProfile:savedProfile('increment','gpu')}));

test('finite typed prepared inputs retain exact words across JS/CPU and fresh validation',async()=>fixture(async(runtime,cpuCalls,wasmLoads,packCalls)=>{
 const values=new Float32Array(128);values.set([1/3,-0,Math.fround(1e-40)]);const expected=Array.from(values);
 const prepared=runtime.prepareCall('floatIdentity',[values]);values.fill(99);
 assert.equal(packCalls(),0);
 const a=(await prepared.run({backend:'javascript'})).value;assert(Array.isArray(a));assert.deepEqual(a,expected);a.fill(9);
 const b=(await prepared.run({backend:'cpu'})).value;assert.deepEqual(b,expected);b.fill(8);
 assert.deepEqual((await prepared.run({backend:'javascript'})).value,expected);
 assert.equal(packCalls(),0,'validated typed capture already owns CPU/GPU transport');
 assert.equal(cpuCalls(),1);assert.equal(wasmLoads(),1);
 values[0]=Infinity;
 assert.throws(()=>runtime.prepareCall('floatIdentity',[values]),/f32 input overflow/);
 await assert.rejects(runtime.call('floatIdentity',[values],{backend:'cpu'}),/f32 input overflow/);
 assert.deepEqual((await prepared.run({backend:'cpu'})).value,expected);
 await prepared.close();
},{backend:'auto'}));

test('known JavaScript preparation retains native capture until a CPU override',async()=>fixture(async(runtime,cpuCalls,wasmLoads,packCalls)=>{
 const input=new Float32Array(128);input.set([1/3,-0]);const expected=Array.from(input);
 const prepared=runtime.prepareCall('floatIdentity',[input]);input.fill(9);
 assert.deepEqual((await prepared.run()).value,expected);assert.equal(packCalls(),0);
 assert.deepEqual((await prepared.run({backend:'cpu'})).value,expected);assert.equal(packCalls(),1);
 assert.deepEqual((await prepared.run()).value,expected);assert.equal(cpuCalls(),1);await prepared.close();
},{backend:'javascript'}));

test('ordinary prices cannot select the different prepared-call lifetime',async()=>fixture(async runtime=>{
 assert.equal((await runtime.call('floatIdentity',[[1/3]])).backend,'javascript');
 const prepared=runtime.prepareCall('floatIdentity',[[1/3]]);
 const r=await prepared.run();assert.equal(r.backend,'cpu');assert.match(r.reason,/no comparable saved profile/);
 assert.deepEqual(r.value,[Math.fround(1/3)]);await prepared.close();
},{backend:'auto',targetKey:'test',costProfile:savedProfile('floatIdentity')}));

test('profile-free direct automatic CPU retains submission validation and capture',async()=>fixture(async runtime=>{
 const xs=[4294967295,7],pending=runtime.call('increment',[xs]);xs.fill(0);
 const result=await pending;assert.equal(result.backend,'cpu');assert.match(result.reason,/compiled CPU baseline/);assert.deepEqual(result.value,[0,8]);
 await assert.rejects(runtime.call('increment',[xs],{placement:'wrong'}),/placement/);
 await assert.rejects(runtime.call('increment',[]),/argument count/);
},{backend:'auto'}));

// Call arguments are literal typed values; plan references belong only to plans.
test('single-field step records remain values in ordinary and prepared calls',async()=>fixture(async runtime=>{
 assert.equal((await runtime.call('stepRecord',[{step:7}])).value,7);
 const captured=runtime.prepareCall('stepRecord',[{step:9}]);
 for(const backend of ['javascript','cpu','auto'])assert.equal((await captured.run({backend})).value,9);
 await captured.close();
},{backend:'auto',targetKey:'test',costProfile:savedProfile('stepRecord')}));


test('missing physical identity cannot acquire a prepared-call measurement key',async()=>{
 const scope=JSON.stringify(['ink-prepared-call-v2',null]);
 const costProfile={schema:1,target_key:'test',models:{[scope]:{boundary:'captured-owned',domains:{},backends:{cpu:{intercept_ns:100,terms:{}},javascript:{intercept_ns:1,terms:{}}}}}};
 await fixture(async runtime=>{
  const prepared=runtime.prepareCall('floatIdentity',[[1.25,-0]]);
  const result=await prepared.run();assert.equal(result.backend,'cpu');assert.deepEqual(result.value,[1.25,-0]);
  assert.deepEqual((await prepared.run({backend:'javascript'})).value,[1.25,-0]);
  await prepared.close();
 },{backend:'auto',targetKey:'test',costProfile,gpuImplementationSha256:null});
});

test('complete pipeline price scope distinguishes wiring, labels, feedback and port distribution',async()=>fixture(async(runtime,cpuCalls,wasmLoads,packCalls,reload)=>{
 const plan={inputs:{rows:[1,2]},steps:[{id:'a',call:'increment',args:[{input:'rows'}]},{id:'b',call:'increment',args:[{step:'a'}]}],outputs:['b']};
 const dependent=await runtime.describePipelineCall(plan);
 const independent=structuredClone(plan);independent.steps[1].args=[{input:'rows'}];
 const other=await runtime.describePipelineCall(independent);
 assert.notEqual(dependent.scope,other.scope);assert.deepEqual(dependent.features,other.features);
 const domains=Object.fromEntries(Object.entries(dependent.features).map(([name,value])=>[name,[value,value]]));
 const measured=await reload({targetKey:'wiring',costProfile:{schema:1,target_key:'wiring',models:{[dependent.scope]:{boundary:dependent.boundary,domains,backends:{cpu:{intercept_ns:1000,terms:{}},javascript:{intercept_ns:10,terms:{}}}}}}});
 const first=await measured.pipeline(plan);assert.equal(first.backend,'javascript');assert.deepEqual(first.values.b,[3,4]);
 const second=await measured.pipeline(independent);assert.equal(second.backend,'cpu');assert.deepEqual(second.values.b,[2,3]);
 const labels=structuredClone(plan);labels.steps[0].id='renamed';labels.steps[1].args=[{step:'renamed'}];assert.notEqual((await runtime.describePipelineCall(labels)).scope,dependent.scope);
 const outputs=structuredClone(plan);outputs.outputs=['a'];assert.notEqual((await runtime.describePipelineCall(outputs)).scope,dependent.scope);
 const feedback=structuredClone(plan);feedback.feedback={rows:'a'};feedback.iterations=2;
 const feedbackOther=structuredClone(feedback);feedbackOther.feedback.rows='b';assert.notEqual((await runtime.describePipelineCall(feedback)).scope,(await runtime.describePipelineCall(feedbackOther)).scope);
 const prepared=runtime.prepareCall('increment',[[1,2]]);const description=await prepared.describe();assert.notEqual(description.scope,(await runtime.describePipelineCall({steps:[{id:'result',call:'increment',args:[[1,2]]}],outputs:['result']})).scope);await prepared.close();await assert.rejects(prepared.describe(),/closed/);
 await measured.close();await runtime.close();await assert.rejects(runtime.describePipelineCall(plan),/closed/);
},{backend:'auto'}));

test('pipeline context memoization keeps complete keys, detached replies and fresh ingress checks',async()=>fixture(async runtime=>{
 const plan={inputs:{rows:[1,2]},steps:[{id:'a',call:'increment',args:[{input:'rows'}]}],outputs:['a']};
 const first=await runtime.describePipelineCall(plan),scope=first.scope,features=structuredClone(first.features);
 first.scope='changed';first.features.input_bytes=999;first.required_domains.length=0;
 const next=await runtime.describePipelineCall(plan);assert.equal(next.scope,scope);assert.deepEqual(next.features,features);assert.ok(next.required_domains.length>0);
 const pending=runtime.describePipelineCall(plan);plan.steps[0].id='changed';plan.outputs[0]='changed';assert.equal((await pending).scope,scope);assert.notEqual((await runtime.describePipelineCall(plan)).scope,scope);
 plan.inputs.rows[0]=-1;await assert.rejects(runtime.describePipelineCall(plan),/u32|range/);
 await runtime.close();
},{backend:'auto'}));
