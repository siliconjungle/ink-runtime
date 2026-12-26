import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Record WebGPU copies in order, including acquire and submit boundaries.
// Use the real application device and queue with a tiny solid-color frame.
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'ink-subview-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const file of ['device.mjs','queue.mjs','gl.mjs'])
    await copyFile(new URL('../hosts/application/web/'+file,import.meta.url),join(root,file));
  for(const [file,code] of Object.entries({
    manifest:'export default {render_size:{width:8,height:4},web_graphics:"webgpu",frame:{passes:[]}};',
    assets:'export async function sourceWords(){return {color:new Uint32Array(4)}}',
    // Any eager evaluation on this WebGPU path would parse all GLSL too.
    stages:'throw new Error("WebGPU imported WebGL stages"); export default {}',
    render:`export async function createRenderFrame(){
      return {bind:b=>b,close(){},draw(encoder,target,{color}){
        encoder.paint(target,color[0]+color[1]);
      }};
    }`,
  }))await writeFile(join(root,file+'.mjs'),code);
  const {createDevice,checkedRegions}=await import(pathToFileURL(join(root,'device.mjs')));
  const screen=new Uint32Array(32);
  const history=[],writes=[];
  let acquisitions=0;
  const device={
    lost:new Promise(()=>{}),destroy(){},addEventListener(){},pushErrorScope(){},popErrorScope(){},
    queue:{
      writeBuffer(buffer,offset,words){writes.push([...words]);buffer.set(words,offset/4);},
      submit(commands){for(const run of commands)run();},
      async onSubmittedWorkDone(){},
    },
    createBuffer({size}){return Object.assign(new Uint32Array(size/4),{destroy(){}});},
    createTexture({size}){return Object.assign(new Uint32Array(size.width*size.height),
      {destroy(){},createView(){return this;}});},
    createCommandEncoder(){
      const ops=[];
      return {
        paint(texture,color){ops.push(()=>{texture.fill(color);history.push(color);});},
        copyTextureToTexture(src,dst,{width,height}){
          ops.push(()=>{
            for(let i=0;i<height;i++){
              const offset=({origin})=>((origin?.y??0)+i)*8+(origin?.x??0);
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
  const renderer=await createDevice(canvas,{});
  t.after(()=>renderer.close());
  return {renderer,screen,history,writes,acquired:()=>acquisitions,checkedRegions,
    upload:words=>renderer.upload({name:'color',words})};
}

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
