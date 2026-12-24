import assert from 'node:assert/strict';
import {copyFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

test('taps supply the button position and locked clicks preserve relative motion', async t => {
  // The compiler supplies a per-application manifest beside the host modules.
  const dir=await mkdtemp(join(tmpdir(), 'ink-web-tap-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['platform','gamepad','assets']){
    await copyFile(new URL('../hosts/application/web/'+name+'.mjs',import.meta.url),join(dir,name+'.mjs'));
  }
  await writeFile(join(dir,'manifest.mjs'),'export default {};');
  const {connectInput}=await import(pathToFileURL(join(dir,'platform.mjs')));
  const doc=new EventTarget(),canvas=new EventTarget(),received=[];
  globalThis.document=doc;
  globalThis.window=new EventTarget();
  globalThis.ResizeObserver=class {observe(){} disconnect(){}};
  t.after(()=>{delete globalThis.document;delete globalThis.window;delete globalThis.ResizeObserver;});
  let capture;
  Object.assign(canvas,{focus(){},style:{},clientWidth:320,clientHeight:240,
    setPointerCapture(id){capture=id;},getBoundingClientRect:()=>({left:10,top:15.5})});
  const host=connectInput(canvas,(...event)=>received.push(event),{async resume(){}},assert.fail);
  const fire=(type,x,y)=>canvas.dispatchEvent(Object.assign(new Event(type),{
    pointerId:5,button:0,clientX:x,clientY:y,movementX:2,movementY:-3
  }));
  received.length=0;
  fire('pointerdown',30,45.5);
  fire('pointerup',322.25,104);
  assert.equal(capture,5);
  assert.deepEqual(received.splice(0),[
    ['Pointer',{position:{Some:{x:20,y:30}},delta:{x:0,y:0}}],
    ['Button',{button:0,down:true}],
    ['Pointer',{position:{Some:{x:312.25,y:88.5}},delta:{x:0,y:0}}],
    ['Button',{button:0,down:false}],
  ]);
  doc.pointerLockElement=canvas;
  fire('pointermove',10,11);
  fire('pointerdown',10,11);
  fire('pointerup',10,11);
  assert.deepEqual(received.splice(0),[
    ['Pointer',{position:{None:null},delta:{x:2,y:-3}}],
    ['Button',{button:0,down:true}],['Button',{button:0,down:false}],
  ]);
  doc.pointerLockElement=null;
  fire('pointercancel',10,11);
  assert.deepEqual(received.splice(0),[['Focus',false]]);
  host.close();
  fire('pointerdown',30,45.5);
  assert.deepEqual(received,[]);
});
