import assert from 'node:assert/strict';
import {copyFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const vertex='#version 300 es\nprecision highp float;\nprecision highp int;\n'+
  'void main() { uint id = uint(gl_VertexID); gl_Position = vec4(float(id)); }';
const fragment='#version 300 es\nprecision highp float;\nout vec4 inkBaseVertex;\n'+
  'void main() { inkBaseVertex = vec4(1.0); }';
const draw={index16:'faces',packed_count:'jobs',vertices:0,instances:0};
const pass={vertex:'v',fragment:'f',bindings:[],attachments:[{target:'surface',load:true}],topology:'Triangles',draw};

async function fixture(t,passes,words) {
  const dir=await mkdtemp(join(tmpdir(),'ink-index-gl-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(new URL('../hosts/application/web/gl.mjs',import.meta.url),join(dir,'gl.mjs'));
  const stages={v:{stage:'Vertex',source:vertex,resources:[]},f:{stage:'Fragment',source:fragment,resources:[]}};
  const manifest={frame:{textures:[],passes}};
  for(const [name,value] of Object.entries({manifest,stages:{stages}}))
    await writeFile(join(dir,name+'.mjs'),'export default '+JSON.stringify(value)+';');
  const {createGLFrame}=await import(pathToFileURL(join(dir,'gl.mjs')));
  const gl=recordGL();
  const frame=createGLFrame(gl,4,4,words);
  t.after(()=>frame.close());
  return {frame,gl};
}

// Model the actual element binding, byte offset and bufferSubData source
// window. Keep a snapshot of each draw so later uploads cannot change it.
function recordGL(){
  const calls=[],sources=[],buffers=[],deleted=[],textures=[];
  let current,base,texture;
  const create=()=>({});
  const gl={
    calls,sources,buffers,deleted,textures,
    ELEMENT_ARRAY_BUFFER:1,UNIFORM_BUFFER:2,UNSIGNED_INT:3,TRIANGLES:4,
    NO_ERROR:0,FRAMEBUFFER_COMPLETE:1,R32UI:2,
    getParameter:()=>4096,getError:()=>0,isContextLost:()=>false,
    createShader:create,createProgram:create,createVertexArray:create,createTexture:create,
    createFramebuffer:create,checkFramebufferStatus:()=>1,
    getShaderParameter:()=>true,getProgramParameter:()=>true,
    shaderSource(_,source){sources.push(source);},
    getUniformLocation:(_,name)=>name,
    uniform1i(name,value){assert.equal(name,'inkBaseVertexX');base=value;},
    createBuffer(){const b={};buffers.push(b);return b;},
    deleteBuffer(b){deleted.push(b);},
    bindBuffer(target,b){assert.equal(target,gl.ELEMENT_ARRAY_BUFFER);current=b;},
    bufferData(_,bytes){current.data=new Uint32Array(bytes/4);},
    bufferSubData(_,offset,data,start,length){current.data.set(data.subarray(start,start+length),offset/4);},
    bindTexture(_,value){texture=value;},
    texStorage2D(_,levels,format,w,h){
      if(format!==gl.R32UI)return;
      texture.width=w;
      texture.words=new Uint32Array(w*h);
      textures.push(texture.words);
    },
    texSubImage2D(target,level,x,y,w,h,format,type,data,start=0){
      for(let i=0;i<h;i++)texture.words.set(data.subarray(start+i*w,start+(i+1)*w),(y+i)*texture.width+x);
    },
    drawElementsInstanced(mode,count,type,offset,n){
      assert.equal(mode,gl.TRIANGLES);assert.equal(type,gl.UNSIGNED_INT);
      calls.push([base,n,...current.data.slice(offset/4,offset/4+count)]);
    },
    drawArraysInstanced(...args){calls.push(['arrays',...args]);},
  };
  for(const fn of ('bindVertexArray deleteVertexArray texParameteri deleteTexture '+
    'deleteFramebuffer bindFramebuffer framebufferTexture2D drawBuffers deleteProgram attachShader '+
    'compileShader deleteShader linkProgram useProgram disable enable blendFunc blendEquation frontFace '+
    'viewport scissor blitFramebuffer').split(' '))gl[fn]=()=>{};
  return gl;
}

test('indexed and ordinary draws share a vertex entry without sharing base offsets',async t=>{
  const ordinary={...pass,draw:{vertices:6,instances:2,packed_count:null}};
  const words={faces:Uint32Array.of(0xffff0000,0x00020001,0x00040003),
    jobs:Uint32Array.of(4,3,2,1,2147418112,0, 0,1,0,0,0, 3,0,0,0,0, 3,1,3,0,0)};
  const {frame,gl}=await fixture(t,[pass,ordinary,pass],words);
  await frame.draw();
  const rows=[[2147418112,2,65535,1,2],[0,1,2,3,4]];
  assert.deepEqual(gl.calls,[...rows,['arrays',gl.TRIANGLES,0,6,2],...rows]);
  assert.match(gl.sources[0],/uniform highp int inkBaseVertexX;/);
  assert.ok(gl.sources[0].includes('uint((gl_VertexID + inkBaseVertexX))'));
  assert.equal(gl.sources[1],fragment);
  assert.equal(gl.sources[2],vertex);
  assert.equal(gl.buffers.length,1);
  gl.calls.length=0;
  frame.upload('faces',Uint32Array.of(0x00070006,0x00090008,0x000b000a));
  frame.upload('jobs',Uint32Array.of(1,3,3,0,12,0));
  await frame.draw();
  assert.deepEqual(gl.calls,[[12,3,6,7,8],['arrays',gl.TRIANGLES,0,6,2],[12,3,6,7,8]]);
  frame.close();frame.close();
  assert.deepEqual(gl.deleted,gl.buffers);
});

test('index uploads cross the expansion window and refresh a shared word texture',async t=>{
  const faces=new Uint32Array(65537);
  faces.set([0x00050004,0x00070006],65535);
  const jobs=Uint32Array.of(1,3,1,131071,1,0);
  const bound={...pass,bindings:[{source:'faces',resource:'ReadOnlyStorage',slot:0}]};
  const other={...pass,draw:{...draw,index16:'other',packed_count:'small'}};
  const words={faces,jobs,other:Uint32Array.of(0x00090008,10),small:Uint32Array.of(1,3,1,0,3,0)};
  const {frame,gl}=await fixture(t,[bound,other],words);
  await frame.draw();
  assert.equal(gl.textures[0][65537],0x00070006);
  faces[65536]=0xffff000a;
  frame.upload('faces',faces);
  await frame.draw();
  assert.deepEqual(gl.calls,[[1,1,5,6,7],[3,1,8,9,10],[1,1,5,10,65535],[3,1,8,9,10]]);
  assert.equal(gl.textures[0][65537],0xffff000a);
});

test('resize keeps indexed GL buffers and programs and retargets the final blit',async t=>{
  const {frame,gl}=await fixture(t,[pass],{faces:Uint32Array.of(0x00010000,2),
    jobs:Uint32Array.of(1,3,1,0,0,0)});
  const blits=[];
  gl.blitFramebuffer=(...args)=>blits.push(args.slice(0,8));
  const count=gl.sources.length;
  frame.resize({width:7,height:3});
  await frame.draw();
  assert.throws(()=>frame.resize({width:4097,height:1}),/target limit/);
  await frame.draw();
  assert.deepEqual(blits,Array(2).fill([0,0,7,3,0,3,7,0]));
  assert.equal(gl.sources.length,count);
  assert.deepEqual(gl.calls,Array(2).fill([0,1,0,1,2]));
});
