// node --test tests/application-focus.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// Exercise createApplication's actual event and close paths without a GPU
// or generated model. Deliver the event through the model's onEvent hook.
const source=await readFile(new URL('../hosts/application/web/application.mjs',import.meta.url),'utf8');
const shell=`
  const manifest={title:'Test'};
  const createDevice=async()=>({close(){},requestResolution(){}});
  const connectInput=()=>({poll(){},close(){}});
  const createModel=async({onEvent})=>({version:0,step:({event,events})=>event?onEvent(event):{present:true,events},close(){}});
`;
const code=shell+source.replace(/^(?:import |export \{).*$/gm,'');
const {createApplication}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));

async function fixture(t,options={}) {
  const frames=new Map(),nodes=[];
  let next=0;
  const doc={
    getElementById:id=>nodes.find(n=>n.id===id),
    createElement:()=>({style:{},textContent:'',setAttribute(k,v){this[k]=v;},
      remove(){nodes.splice(nodes.indexOf(this),1);}}),
  };
  const canvas={ownerDocument:doc,after(node){nodes.push(node);},
    getAttribute(k){return this[k];},setAttribute(k,v){this[k]=v;},removeAttribute(k){delete this[k];},
    'aria-label':'Game','aria-describedby':'instructions'};
  doc.activeElement=canvas;
  const globals={document:doc,requestAnimationFrame:fn=>{frames.set(++next,fn);return next;},
    cancelAnimationFrame:id=>frames.delete(id)};
  for(const [key,value] of Object.entries(globals)){
    const previous=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>previous?Object.defineProperty(globalThis,key,previous):delete globalThis[key]);
  }
  const sink={close(){}};
  const app=await createApplication(canvas,{autostart:false,assets:sink,storage:sink,audio:sink,...options});

  return {app,canvas,nodes,frames,paint(){for(const fn of frames.values())fn();frames.clear();},
    send:controls=>app.step({event:{value:{protocol:'ink.focus.v1',controls}}})};
}

const volume={seat:0,surface:'Audio',role:'slider',label:'Volume',value:'75%',hint:'',position:1,total:3};

test('display scale follows zoom without a resize and never enters a replay',async t=>{
  for(const live of [true,false]){
    const {app,canvas}=await fixture(t,{live,onEvent:()=>true});
    const set=scaleToken=>app.step({event:{value:{protocol:'ink.resolution.v1',width:740,height:480,scaleToken}}});
    const density=async()=> (await app.tick()).events.map(({type,value})=>[type,value.token,...value.result.Ok]);
    canvas.ownerDocument.defaultView={devicePixelRatio:1.25};
    await set(undefined);
    assert.deepEqual(await density(),[]);
    await set(87n);
    assert.deepEqual(await density(),live?[['Completion',87,81920]]:[]);
    await set(87);
    assert.deepEqual(await density(),[]);
    canvas.ownerDocument.defaultView.devicePixelRatio=2;
    assert.deepEqual(await density(),live?[['Completion',87,131072]]:[]);
    await set(0);
    assert.deepEqual(await density(),live?[['Completion',0,131072]]:[]);
    canvas.ownerDocument.defaultView.devicePixelRatio=NaN;
    assert.deepEqual(await density(),live?[['Completion',0,65536]]:[]);
    await app.close();
  }
});

test('accepted focus follows the displayed value, clears and detaches',async t=>{
  let accept=false;
  const {app,canvas,nodes,frames,paint,send}=await fixture(t,{onEvent:()=>accept});
  await send([volume]);
  assert.equal(nodes.length,0);
  accept=true;
  await send([volume]);
  paint();
  assert.equal(nodes.length,1);
  const region=nodes[0];
  assert.equal(region.role,'status');
  assert.equal(region['aria-live'],'polite');
  assert.equal(region['aria-atomic'],'true');
  assert.equal(region.textContent,'Audio, Volume, slider, 75%, 1 of 3');
  assert.equal(canvas['aria-describedby'],'instructions '+region.id);
  await send([volume]);
  assert.equal(frames.size,0);
  await send([{...volume,value:'80%'}]);
  paint();
  assert.equal(region.textContent,'Audio, Volume, slider, 80%, 1 of 3');
  await send([volume]);
  await send([]);
  paint();
  assert.equal(region.textContent,'');
  assert.equal(canvas['aria-describedby'],'instructions');
  await send([{...volume,seat:1,label:'<Play>'}]);
  paint();
  assert.equal(region.textContent,'Player 2, Audio, <Play>, slider, 75%, 1 of 3');
  assert.equal(document.activeElement,canvas);
  assert.equal(canvas['aria-label'],'Game');
  await send([volume]);
  await app.close();
  assert.equal(frames.size,0);
  assert.equal(nodes.length,0);
  assert.equal(canvas['aria-describedby'],'instructions');
});

test('replay delivers optional callbacks without announcements',async t=>{
  const seen=[];
  const {app,send,nodes,frames}=await fixture(t,{live:false,onEvent:e=>seen.push(e.value)});
  await send([volume]);
  assert.deepEqual(seen,[{protocol:'ink.focus.v1',controls:[volume]}]);
  assert.equal(nodes.length,0);
  assert.equal(frames.size,0);
  await app.close();
});
