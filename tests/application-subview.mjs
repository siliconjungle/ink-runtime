import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,copyFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Record WebGPU copies in order, including acquire and submit boundaries.
// Use the real application device and queue with a tiny solid-color frame.
async function fixture(t,source=new Uint32Array(4),options={}) {
  const root=await mkdtemp(join(tmpdir(),'ink-subview-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const file of ['device.mjs','queue.mjs','gl.mjs','model-host.mjs'])
    await copyFile(new URL('../hosts/application/web/'+file,import.meta.url),join(root,file));
  for(const [file,code] of Object.entries({
    manifest:'export default {web_cpu:"javascript",render_size:{width:8,height:4},web_graphics:"webgpu",frame:{passes:[]}};',
    assets:'export async function sourceWords({source}){return {color:source}}',
    // Any eager evaluation on this WebGPU path would parse all GLSL too.
    stages:'throw new Error("WebGPU imported WebGL stages"); export default {}',
    render:`export async function createRenderFrame(){
      return {bind:b=>({...b,invalidate:name=>b[name].invalidations.push(name)}),close(){},draw(encoder,target,{color}){
        encoder.paint(target,color[0]+color[1]);
      }};
    }`,
  }))await writeFile(join(root,file+'.mjs'),code);
  const {createDevice,checkedRegions}=await import(pathToFileURL(join(root,'device.mjs')));
  const screen=new Uint32Array(32);
  const history=[],writes=[],invalidations=[];
  let acquisitions=0,lose,destroyed=0;
  const device={
    limits:{maxTextureDimension2D:16},
    get lost(){return new Promise(resolve=>{lose=resolve;});},
    destroy(){destroyed++;},addEventListener(){},pushErrorScope(){},popErrorScope(){},
    queue:{
      writeBuffer(buffer,offset,words){writes.push([...words]);buffer.set(words,offset/4);},
      submit(commands){for(const run of commands)run();},
      async onSubmittedWorkDone(){},
    },
    createBuffer({size}){return Object.assign(new Uint32Array(size/4),{invalidations,destroy(){}});},
    createTexture({size}){return Object.assign(new Uint32Array(size.width*size.height),
      {destroy(){},createView(){return this;}});},
    createCommandEncoder(){
      const ops=[];
      return {
        paint(texture,color){ops.push(()=>{texture.fill(color);history.push(color);});},
        copyTextureToTexture(src,dst,{width,height}){
          ops.push(()=>{
            for(let i=0;i<height;i++){
              const offset=({origin})=>((origin?.y??0)+i)*canvas.width+(origin?.x??0);
              dst.texture.set(src.texture.subarray(offset(src),offset(src)+width),offset(dst));
            }
          });
        },
        finish(){return ()=>{for(const run of ops)run();};},
      };
    },
  };
  const gpu={getPreferredCanvasFormat:()=> 'rgba8unorm',requestAdapter:()=>({requestDevice:()=>device})};
  for(const [key,value] of Object.entries({navigator:{gpu},GPUBufferUsage:{},GPUTextureUsage:{}})){
    const saved=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(saved)Object.defineProperty(globalThis,key,saved);else delete globalThis[key];});
  }
  const canvas={getContext:()=>({
    configure(){},unconfigure(){},getCurrentTexture(){acquisitions++;return screen;},
  })};
  const renderer=await createDevice(canvas,{source},options);
  t.after(()=>renderer.close());
  return {root,renderer,canvas,screen,history,writes,invalidations,destroyed:()=>destroyed,acquired:()=>acquisitions,checkedRegions,
    lose:()=>lose({reason:'device loss'}),
    upload:words=>renderer.upload({name:'color',words})};
}

test('matching prefixes preserve prepared data and never clear or inflate a pending write',async t=>{
  const {renderer,history,upload,writes,invalidations}=await fixture(t,Uint32Array.of(9,5,2,7));
  upload([9,5]);
  upload(Uint32Array.of(9,5,2,7));
  await renderer.flush(true);
  assert.deepEqual(invalidations,[]);
  upload([4,3,8]);
  upload(Uint32Array.of(4,3));
  upload([6]);
  upload([6,3,8,7]);
  await renderer.flush(true);
  upload(Uint32Array.of(1));
  upload(Uint32Array.of(1,3,8,7));
  await renderer.flush(false);
  upload([1,3,8,7]);
  await renderer.flush(true);
  assert.deepEqual(writes,[[9,5,2,7],[6,3,8],[1]]);
  assert.deepEqual(history,[14,9,4]);
  assert.deepEqual(invalidations,['color','color']);
});

test('compare the resulting uint32 words and read ordinary array elements once',async t=>{
  const {renderer,upload,writes}=await fixture(t);
  const high=0xffffffff;
  let reads=0;
  upload([0,0x100000007,0,NaN]);
  await renderer.flush();
  const values=[0,7,-0,Infinity];
  Object.defineProperty(values,0,{get(){reads++;return -1;}});
  upload(values);
  await renderer.flush();
  upload(Int32Array.of(-1,7,0,0));
  upload(Float64Array.of(0x1ffffffff,7.98,-0,NaN));
  upload([high,7,0,-0.2]);
  await renderer.flush();
  assert.equal(reads,1);
  assert.deepEqual(writes,[[0,0,0,0],[0,7,0,0],[high,7,0,0]]);
});

test('reused typed views detect a single changed word anywhere in the prefix',async t=>{
  const source=new Uint32Array(257);
  const {renderer,upload,writes,invalidations}=await fixture(t,source);
  const backing=new Uint32Array(262);
  const view=backing.subarray(3,260);
  for(const index of [256,128,221,0]){
    upload(view);
    await renderer.flush();
    backing[3+index]++;
    upload(view);
    await renderer.flush();
    assert.deepEqual(writes.at(-1),[...view]);
  }
  // Even an overlapping source must copy as if from a snapshot.
  const expected=source.slice(1);
  upload(source.subarray(1));
  await renderer.flush();
  assert.deepEqual(writes.at(-1),[...expected]);
  assert.equal(writes.length,6);
  assert.equal(invalidations.length,5);
});

test('compare subviews at draw time after snapshotting borrowed storage',async t=>{
  const {renderer,history,writes,invalidations,upload}=await fixture(t);
  const box=[{x:0,y:0,width:1,height:1}];
  const data=Uint32Array.of(2,3);
  upload(data);
  renderer.subview(box);
  upload(data);
  data[1]=4;
  renderer.subview(box);
  upload(data);
  data[1]=3;
  renderer.subview(box);
  upload(data);
  upload([2]);
  data.fill(99);
  await renderer.flush(true);
  assert.deepEqual(history,[5,5,6,5]);
  assert.deepEqual(writes,[[0,0,0,0],[2,3],[2,4],[2,3]]);
  assert.equal(invalidations.length,3);
});

test('recovery seeds pending edits and keeps newer writes made after the seed',async t=>{
  const {renderer,history,writes,invalidations,upload,lose}=await fixture(t);
  upload([1,2,3]);
  renderer.hardware.popErrorScope=async()=>{upload([7,8]);};
  lose();
  await Promise.resolve();
  assert(!renderer.available);
  await renderer.recover();
  upload([7,8,3]);
  await renderer.flush(true);
  assert.deepEqual(history,[15]);
  assert.deepEqual(writes,[[0,0,0,0],[1,2,3,0],[7,8]]);
  assert.deepEqual(invalidations,['color']);
});

test('the GPU receives only the dirty prefix while later draws retain the tail',async t=>{
  const {renderer,history,upload,writes}=await fixture(t);
  assert.deepEqual(writes,[[0,0,0,0]]);
  upload([8,3,9]);
  upload([2]);
  upload([]);
  await renderer.flush(true);
  upload([4]);
  renderer.subview([{x:0,y:0,width:1,height:1}]);
  upload([7,5]);upload([6]);
  renderer.subview([{x:1,y:0,width:1,height:1}]);
  upload([8]);
  await renderer.flush(true);
  upload([]);
  await renderer.flush(true);
  assert.deepEqual(writes,[[0,0,0,0],[2,3,9],[4],[6,5],[8]]);
  assert.deepEqual(history,[5,7,11,13,13]);
});

test('multiple regions share a draw, later layers win and the canvas is presented once',async t=>{
  const {renderer,screen,history,acquired,upload}=await fixture(t);
  upload([1,0]);
  const right={x:4,y:0,width:4,height:4};
  renderer.subview([right,{x:0,y:0,width:1,height:1}]);
  right.width=1;
  const borrowed=new Uint32Array([25,2]);
  upload(borrowed);borrowed.fill(55);
  upload([0]);
  renderer.subview([{x:1,y:1,width:6,height:1}]);
  upload([1]);
  assert.equal(await renderer.flush(true),true);
  assert.deepEqual(history,[1,2,3]);
  assert.deepEqual([...screen],[
    2,1,1,1,2,2,2,2,
    1,3,3,3,3,3,3,2,
    1,1,1,1,2,2,2,2,
    1,1,1,1,2,2,2,2,
  ]);
  assert.equal(acquired(),1);
  await renderer.flush(true);
  assert.equal(acquired(),2);
  assert.ok(screen.every(p=>p===3));
});

test('invalid regions and excess layers fail without consuming a valid layer',async t=>{
  const {renderer,history,screen,acquired,checkedRegions,upload}=await fixture(t);
  const box={x:0,y:0,width:8,height:4};
  for(const bad of [{x:-1},{y:1},{height:0},{width:9},{width:1.1},{x:NaN}])
    assert.throws(()=>renderer.subview([{...box,...bad}]),RangeError);
  for(const bad of [[],Array(17).fill(box)])assert.throws(()=>checkedRegions(bad),RangeError);
  for(let i=1;i<=7;i++){renderer.subview([box]);upload([i]);}
  assert.throws(()=>renderer.subview([box]),RangeError);
  assert.throws(()=>upload([1,2,3,4,5]),/outside declared buffer/);
  await renderer.flush(false);
  assert.deepEqual(history,[]);
  assert.equal(acquired(),0);
  await renderer.flush(true);
  assert.ok(screen.every(p=>p===7));
  assert.deepEqual(history,[7]);
});

test('lost device unblocks an outstanding fence and restores split frame prefixes once',async t=>{
  const changes=[];
  const {root,renderer,upload,screen,acquired,lose,destroyed}=await fixture(t,undefined,{
    presentationTimeoutMs:1000,onDevice:up=>changes.push(up),
  });
  const queue=renderer.hardware.queue;
  // This fence never settles. The loss callback must release it, not the deadline.
  let called=0;
  queue.onSubmittedWorkDone=()=>{
    if(++called===3){queueMicrotask(lose);return new Promise(()=>{});}
    return Promise.resolve();
  };
  upload([4,5]);
  renderer.subview([{x:4,y:0,width:4,height:4}]);
  upload([11]);
  // Exercise the real effect dispatcher. A single commit has one Store
  // effect followed by Present. No storage read or second step is allowed.
  await writeFile(join(root,'platform.mjs'),'export const storageBytes=4096;');
  await writeFile(join(root,'model.mjs'),`
    export function createState(){
      let payload={Ok:{item0:{key:'slot',bytes:[4,5],token:17}}};
      for(let i=0;i<7;i++)payload={Err:payload};
      return {version:0,outbox:[],bind(){return ()=>({
        committed:true,version:++this.version,events:[],result:{present:true,commands:[{payload}]}
      });}};
    }`);
  const {createModel}=await import(pathToFileURL(join(root,'model-host.mjs')));
  const actions=[],faults=[];
  const model=await createModel({execute:c=>actions.push(c),present:()=>renderer.flush(true),
    onFault:(kind,message)=>faults.push([kind,message])});
  t.after(()=>model.close());
  await model.step({sequence:0,dt:0,events:[]});
  assert.deepEqual(faults,[]);
  assert.equal(model.version,'1');
  assert.deepEqual(actions,[{type:'Store',value:{key:'slot',bytes:[4,5],token:17}}]);
  assert.deepEqual(changes,[false,true]);
  assert.equal(destroyed(),1);
  assert.equal(acquired(),2);
  assert.deepEqual([...screen.slice(0,8)],[9,9,9,9,16,16,16,16]);
  renderer.close();
  assert.equal(destroyed(),2);
});

test('first presentation times out once, then fails visibly without a retry loop',async t=>{
  const changes=[];
  const {renderer,destroyed,acquired}=await fixture(t,undefined,{
    presentationTimeoutMs:25,onDevice:up=>changes.push(up),
  });
  renderer.hardware.queue.onSubmittedWorkDone=()=>new Promise(()=>{});
  await assert.rejects(renderer.flush(true),/GPU submission timed out/);
  assert.deepEqual(changes,[false,true,false]);
  assert.equal(renderer.available,false);
  assert.equal(acquired(),2);
  assert.equal(destroyed(),2);
});

test('validation errors cannot authorize a device retry',async t=>{
  const {renderer,destroyed,acquired}=await fixture(t,undefined,{presentationTimeoutMs:1000});
  renderer.hardware.createCommandEncoder=()=>{throw Error('invalid draw');};
  await assert.rejects(renderer.flush(true),/invalid draw/);
  assert.equal(acquired(),0);
  assert.equal(destroyed(),0);
});

test('loss during the replacement cannot start a third device',async t=>{
  const changes=[];
  const {renderer,destroyed,lose}=await fixture(t,undefined,{
    presentationTimeoutMs:1000,onDevice:up=>changes.push(up),
  });
  let fences=0;
  renderer.hardware.queue.onSubmittedWorkDone=()=>{
    if(++fences%2===0){queueMicrotask(lose);return new Promise(()=>{});}
    return Promise.resolve();
  };
  await assert.rejects(renderer.flush(true),/device loss/);
  assert.deepEqual(changes,[false,true,false]);
  assert.equal(renderer.available,false);
  assert.equal(destroyed(),2);
});

test('default host skips a lost fence and uses the restored device on the next frame',async t=>{
  const {renderer,lose,screen,upload}=await fixture(t);
  const queue=renderer.hardware.queue;
  queue.onSubmittedWorkDone=()=>new Promise(()=>{});
  upload([8,9]);
  const pending=renderer.flush(false);
  queue.onSubmittedWorkDone=async()=>{};
  lose();
  assert.equal(await pending,false);
  await renderer.recover();
  assert.equal(await renderer.flush(true),true);
  assert.equal(screen[0],17);
});

test('accepted physical sizes apply on presentation and split odd widths without seams',async t=>{
  const {renderer,canvas,screen,upload,writes,lose}=await fixture(t);
  for(const width of [0,-1,1.5,17,16385,'7',null,2n**60n])
    assert.throws(()=>renderer.requestResolution({width,height:3}),RangeError);
  renderer.requestResolution({width:7n,height:3n});
  upload([4,2]);
  await renderer.flush(false);
  assert.equal(canvas.width,8);
  renderer.subview([{x:4,y:0,width:4,height:4}]);
  upload([8]);
  await renderer.flush(true);
  assert.deepEqual([canvas.width,canvas.height],[7,3]);
  assert.deepEqual([...screen.slice(0,21)],Array(3).fill([6,6,6,6,10,10,10]).flat());
  assert.equal(writes.length,3);
  lose();
  await Promise.resolve();
  await renderer.recover();
  await renderer.flush(true);
  assert.deepEqual([...screen.slice(0,21)],Array(21).fill(10));
  renderer.requestResolution({width:8,height:4});
  await renderer.flush(true);
  assert.deepEqual([...screen],Array(32).fill(10));
});

test('auto negotiation falls back only before ownership, disposes late devices and preserves content errors',async t=>{
  const {root}=await fixture(t);
  await writeFile(join(root,'gl.mjs'),'export function createGLFrame(){return {close(){}}}');
  const contexts=[];
  const canvas={addEventListener(){},getContext(api){contexts.push(api);return {isContextLost:()=>false};}};
  const open=async (id,allowed='both',api='auto')=>{
    await writeFile(join(root,id+'-manifest.mjs'),
      'export default {render_size:{width:8,height:4},web_graphics:"'+allowed+'",frame:{passes:[]}};');
    const source=await readFile(join(root,'device.mjs'),'utf8');
    await writeFile(join(root,id+'.mjs'),source.replace('./manifest.mjs','./'+id+'-manifest.mjs'));
    const {createDevice}=await import(pathToFileURL(join(root,id+'.mjs')));
    return createDevice(canvas,{source:new Uint32Array(4)},{api,presentationTimeoutMs:30});
  };
  navigator.gpu.requestAdapter=()=>({requestDevice:()=>Promise.reject(new DOMException('refused','OperationError'))});
  await assert.rejects(open('forced','both','webgpu'),/refused/);
  await assert.rejects(open('single','webgpu'),/refused/);
  assert.deepEqual(contexts,[]);
  const gl=await open('combined');
  assert.equal(gl.api,'webgl2');
  gl.close();
  let finish,disposed=0;
  navigator.gpu.requestAdapter=()=>({requestDevice:()=>new Promise(resolve=>{finish=resolve;})});
  const fallback=await open('pending');
  finish({destroy(){disposed++;}});
  await Promise.resolve();
  assert.equal(disposed,1);
  fallback.close();
  navigator.gpu.requestAdapter=()=>({requestDevice(){throw new TypeError('bad descriptor');}});
  await assert.rejects(open('bad'),/bad descriptor/);
  assert.deepEqual(contexts,['webgl2','webgl2']);
});

test('a user redraw after two stalls retains the split scene and consumes the retry once',async t=>{
  const {renderer,screen,upload,acquired}=await fixture(t,undefined,{presentationTimeoutMs:25});
  const queue=renderer.hardware.queue;
  queue.onSubmittedWorkDone=()=>new Promise(()=>{});
  upload([2,5]);
  renderer.subview([{x:4,y:0,width:4,height:4}]);
  upload([6]);
  await assert.rejects(renderer.flush(true),/timed out/);
  assert.equal(renderer.stalled,true);
  await assert.rejects(renderer.flush(true),/suspended/);
  assert.equal(acquired(),2);
  queue.onSubmittedWorkDone=async()=>{};
  assert.equal(await renderer.redraw(),true);
  assert.deepEqual([...screen.slice(0,8)],[7,7,7,7,11,11,11,11]);
  await assert.rejects(renderer.redraw(),/No stalled/);
  assert.equal(renderer.stalled,false);
});
