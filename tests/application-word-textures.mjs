import assert from 'node:assert/strict';
import {copyFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'ink-word-gl-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['device','gl','assets','queue']){
    const file=name+'.mjs';
    await copyFile(new URL('../hosts/application/web/'+file,import.meta.url),join(dir,file));
  }
  const pass={vertex:'v',fragment:'f',bindings:[{source:'bank',resource:'ReadOnlyStorage',slot:0}],
    attachments:[{target:'surface',load:true}],draw:{packed_count:null,vertices:3,instances:1}};
  const manifest={render_size:{width:1,height:1},web_graphics:'webgl2',frame:{textures:[],passes:[pass]}};
  const stages={v:{stage:'Vertex',source:'',resources:[]},f:{stage:'Fragment',source:'',resources:[]}};
  for(const [name,value] of Object.entries({manifest,stages:{stages},render:{}}))
    await writeFile(join(dir,name+'.mjs'),'export default '+JSON.stringify(value)+';');
  const {createGLFrame}=await import(pathToFileURL(join(dir,'gl.mjs')));
  const {createDevice}=await import(pathToFileURL(join(dir,'device.mjs')));
  return {createGLFrame,createDevice};
}

// Start with poison bytes, and model the WebGL2 typed srcOffset in elements
// relative to the provided view. Any uninitialized padding stays observable.
function recordedGL(limit){
  let texture;
  const create=()=>({});
  const gl={
    writes:[],banks:[],R32UI:1,RED_INTEGER:2,UNSIGNED_INT:3,NO_ERROR:0,FRAMEBUFFER_COMPLETE:1,
    getParameter:()=>limit,getError:()=>0,isContextLost:()=>false,
    createShader:create,createProgram:create,createVertexArray:create,createTexture:create,
    createFramebuffer:create,checkFramebufferStatus:()=>1,
    getShaderParameter:()=>true,getProgramParameter:()=>true,
    bindTexture(target,t){texture=t;},
    texStorage2D(target,levels,format,w,h){
      if(format!==gl.R32UI)return;
      assert(w>0&&h>0&&w<=limit&&h<=limit);
      Object.assign(texture,{w,h,data:new Uint32Array(w*h).fill(0xbaadf00d)});
      gl.banks.push(texture.data);
    },
    texSubImage2D(target,level,x,y,w,h,format,type,data,start=0){
      assert.equal(format,gl.RED_INTEGER);assert.equal(type,gl.UNSIGNED_INT);
      assert(w>0&&h>0&&x+w<=texture.w&&y+h<=texture.h);
      assert(start>=0&&start+w*h<=data.length&&w*h*4<=8*1024*1024);
      gl.writes.push({data,start,count:w*h});
      for(let i=0;i<h;i++)
        texture.data.set(data.subarray(start+i*w,start+(i+1)*w),(y+i)*texture.w+x);
    },
  };
  for(const key of ('bindVertexArray deleteVertexArray texParameteri deleteTexture deleteFramebuffer '+
    'bindFramebuffer framebufferTexture2D drawBuffers deleteProgram attachShader shaderSource '+
    'compileShader deleteShader linkProgram useProgram disable enable blendFunc blendEquation finish').split(' '))gl[key]=()=>{};
  return gl;
}

test('storage words use the original views across row boundaries and reject allocation changes',async t=>{
  const {createGLFrame}=await fixture(t);
  for(const limit of [1,2,3,5,8,17]){
    for(let n=0;n<limit*limit;n++){
      const gl=recordedGL(limit);
      const bank=new Uint32Array(n+4).fill(0x12345678).subarray(2,2+n);
      for(let i=0;i<n;i++)bank[i]=0xffffffff-i;
      const frame=createGLFrame(gl,1,1,{bank});
      const expected=new Uint32Array(gl.banks[0].length);
      expected[0]=n;expected.set(bank,1);
      assert.deepEqual(gl.banks[0],expected);
      assert(gl.writes.every(x=>x.data===bank || x.data.length<=limit));
      gl.writes.length=0;
      bank.fill(0,0,Math.ceil(n/2));
      frame.upload('bank',bank);
      expected.set(bank,1);
      assert.deepEqual(gl.banks[0],expected);
      assert(gl.writes.every(x=>x.data===bank));
      assert.equal(gl.writes.reduce((s,w)=>s+w.count,0),n);
      assert.throws(()=>frame.upload('bank',new Uint32Array(n+1)),/allocation size/);
      frame.close();
    }
    assert.throws(()=>createGLFrame(recordedGL(limit),1,1,{bank:new Uint32Array(limit*limit)}),/texture exceeds/);
  }
});

test('large immutable banks use bounded transfers without a full-size staging copy',async t=>{
  const {createGLFrame}=await fixture(t),gl=recordedGL(4096);
  const bank=new Uint32Array(2097152+8195);
  bank[2097151]=91;bank[2097152]=92;bank[bank.length-1]=93;
  const frame=createGLFrame(gl,1,1,{bank});
  assert(gl.writes.every(x=>x.data===bank || x.data.length<=4096));
  assert.deepEqual(gl.banks[0].subarray(1,1+bank.length),bank);
  frame.close();
});

test('prefix uploads and context restoration keep the latest complete bank and zero tail',async t=>{
  const {createDevice}=await fixture(t),gl=recordedGL(4);
  const canvas=Object.assign(new EventTarget(),{getContext:()=>gl});
  const initial=Uint32Array.of(11,12,13,14,15,16,17,18,19);
  let loads=0;
  const device=await createDevice(canvas,{
    acquire(){loads++;return new Uint8Array(initial.buffer);},release(){},
  });
  t.after(()=>device.close());
  assert.deepEqual([...gl.banks[0]],[9,...initial,0,0]);
  const upload=words=>device.upload({name:'bank',words});
  gl.writes.length=0;
  upload(initial);upload([11,12]);
  await device.flush(false);
  assert.equal(gl.writes.length,0);
  upload([1,2,3,4,5]);upload([7]);upload([]);
  upload([7,2,3,4,5,16]);
  await device.flush(false);
  assert.equal(gl.writes.reduce((n,w)=>n+w.count,0),initial.length);
  assert.deepEqual([...gl.banks[0]],[9,7,2,3,4,5,16,17,18,19,0,0]);
  assert.deepEqual([...initial],[11,12,13,14,15,16,17,18,19]);
  assert.throws(()=>upload(new Uint32Array(10)),/outside declared buffer/);
  canvas.dispatchEvent(new Event('webglcontextlost',{cancelable:true}));
  assert(!device.available);
  upload([6,0]);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  await device.recover();
  assert(device.available);
  assert.equal(loads,1);
  assert.deepEqual([...gl.banks[1]],[9,6,0,3,4,5,16,17,18,19,0,0]);
  gl.writes.length=0;
  upload([6,0,3,4,5]);
  await device.flush(false);
  assert.equal(gl.writes.length,0);
});
