// node --test tests/application-files.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// Keep createApplication, createModel, ordered outbox delivery, the event queue
// and timed input encoding intact. Supply only the generated state boundary,
// browser surface and unused platform services, entirely in memory.
const web=new URL('../hosts/application/web/',import.meta.url);
async function source(file){
  return (await readFile(new URL(file,web),'utf8'))
    .replace(/^(?:import |export \{).*$/gm,'').replace(/^export /gm,'');
}
const model=(await source('model-host.mjs')).replace("const {createState}=await import('./model.mjs');",'');
const host=await source('application.mjs');
const factory=[
  'export function make({createState,globalThis,document,URL,setTimeout}) {',
  'const manifest={title:"Files",web_cpu:"javascript",timed:true},storageBytes=4194304;',
  'const connectInput=()=>({poll(){},close(){}}),cancelAnimationFrame=()=>{};',
  'const createDevice=async()=>({flush(){},close(){}});',
  model,host,'return {createApplication,replay};}'
].join('\n');
const {make}=await import('data:text/javascript;base64,'+Buffer.from(factory).toString('base64'));

const key={type:'Key',value:{down:true,repeat:false,code:'KeyI'}};
const button={type:'Button',value:{down:true,button:0}};
const click={isTrusted:true,preventDefault(){}};
const open=token=>({protocol:'ink.files.v1',operation:'open',name:'world.inkwell',bytes:[],token});
const save=token=>({...open(token),operation:'save',bytes:[0n,128n,255n]});
const event=(value,commit,position)=>({channel:'FileTransfer',value,commit,position});
const packet=(events,sequence=0)=>({sequence,dt:0,events});

// Inspect the actual Basic(Completion(...)) passed to the next invocation,
// independently of the encoder. Err^7 selects Completion in std:application.
function delivered(input,tag=7){
  return input.events.map(({event})=>{
    let q=event.payload.Ok.item0.payload;
    for(let i=0;i<tag;i++)q=q.Err;
    return q.Ok.item0;
  });
}
async function fixture(t,options={}){
  const dialogs=[],inputs=[],received=[],faults=[],downloads=[],revoked=[];
  const env={};
  let requests=[],focused=0;
  const state={
    version:0,outbox:[],checkpoint(){return [];},
    restore(saved){this.outbox=saved;this.version=1;},
    acknowledgeThrough(commit,position){
      const item=this.outbox[0];
      assert.deepEqual([item.commit,item.position],[commit,position]);
      this.outbox=this.outbox.slice(1);
    },
    bind(){return input=>{
      inputs.push(input);
      const version=++this.version;
      const events=requests.map((v,i)=>event(v,version,i));
      requests=[];
      this.outbox=events;
      return {committed:true,version,events,result:{commands:[],present:true}};
    };}
  };
  const document={
    body:{append(node){dialogs.push(node);}},
    createElement(tag){
      return {tag,append(...children){this.children=children;},showModal(){this.visible=true;},
        close(){this.visible=false;},remove(){assert.ok(dialogs.includes(this));dialogs.splice(dialogs.indexOf(this),1);},
        click(){assert.equal(tag,'a');downloads.push([this.download,this.href]);}};
    }
  };
  const canvas={isConnected:true,focus(){focused++;},ownerDocument:document};
  const blobs=[];
  const api=make({createState:()=>state,globalThis:env,document,
    URL:{createObjectURL(blob){blobs.push(blob);return 'blob:local';},revokeObjectURL(url){revoked.push(url);}},
    setTimeout:fn=>fn()});
  const sink={close(){}};
  const app=await api.createApplication(canvas,{assets:sink,storage:sink,audio:sink,
    autostart:false,onEvent:e=>received.push(e),onFault:f=>faults.push(f),...options});
  t.after(()=>app.close());
  function dialog(){
    assert.equal(dialogs.length,1);
    const modal=dialogs[0];
    assert.equal(modal.visible,true);
    const [prompt,control,cancel]=modal.children;
    return {modal,prompt,control,cancel};
  }
  function stage(...values){requests=values;}
  async function send(value,events=[key]){
    stage(value);
    return app.step(packet(events,state.version));
  }
  async function drain(tag){
    await app.tick();
    return delivered(inputs.at(-1),tag);
  }
  return {app,api,state,inputs,received,dialogs,dialog,stage,send,drain,env,downloads,blobs,revoked,faults,focused:()=>focused};
}

test('opening requires trusted selection and returns only bytes once',async t=>{
  const f=await fixture(t);
  await f.send(open(81n));
  const {control}=f.dialog();
  assert.equal(control.type,'file');
  let reads=0;
  control.files=[{name:'private.inkwell',size:3,arrayBuffer:async()=>{reads++;return Uint8Array.of(0,128,255).buffer;}}];
  await control.onchange({isTrusted:false});
  assert.equal(reads,0);
  assert.deepEqual(await f.drain(),[]);
  await control.onchange(click);
  await control.onchange(click);
  assert.equal(reads,1);
  assert.equal(f.dialogs.length,0);
  assert.equal(f.focused(),1);
  assert.deepEqual(await f.drain(),[{token:81,result:{Ok:[0,128,255]}}]);
  assert.deepEqual(await f.drain(),[]);
});

test('named import asks for the basename and packs the selected bytes without losing the tail',async t=>{
  const f=await fixture(t);
  await f.send({...open(82n),includeName:true});
  const {prompt,control}=f.dialog();
  assert.match(prompt.textContent,/share its name/);
  control.files=[{name:'É.ink',size:5,arrayBuffer:async()=>Uint8Array.of(128,0,127,255,65).buffer}];
  await control.onchange(click);
  assert.deepEqual(await f.drain(),[{token:82,result:{Ok:[0x314c4946,6,5,195,137,46,105,110,107,0xff7f0080,65]}}]);
});

test('unusable names fall back to content alone',async t=>{
  const f=await fixture(t);
  for(const name of ['..','../private','C:\\fakepath\\private','two\nlines','É'.repeat(513)]){
    await f.send({...open(83n),includeName:true});
    const {control}=f.dialog();
    control.files=[{name,size:1,arrayBuffer:async()=>Uint8Array.of(42).buffer}];
    await control.onchange(click);
    assert.deepEqual(await f.drain(),[{token:83,result:{Ok:[42]}}]);
  }
});

test('save completes only after the chosen stream closes',async t=>{
  const f=await fixture(t);
  const actions=[];
  let finish;
  const closing=new Promise(resolve=>{finish=resolve;});
  f.env.showSaveFilePicker=async options=>{
    actions.push(options);
    return {createWritable:async()=>({
      write(data){actions.push([...data]);},
      close(){actions.push('close');return closing;},
      abort(){actions.push('abort');}
    })};
  };
  await f.send(save(42),[button]);
  const {control}=f.dialog();
  await control.onclick({isTrusted:false});
  assert.deepEqual(actions,[]);
  const work=control.onclick(click);
  await control.onclick(click);
  assert.deepEqual(await f.drain(),[]);
  assert.deepEqual(actions,[{suggestedName:'world.inkwell'},[0,128,255],'close']);
  finish();
  await work;
  assert.deepEqual(await f.drain(),[{token:42,result:{Ok:[]}}]);
});

test('replay and stale outbox events never open a picker or synthesize success',async t=>{
  const f=await fixture(t,{snapshot:[event(open(1),1,0)]});
  await f.app.step(packet([key],1));
  assert.equal(f.received[0].value.token,1);
  assert.deepEqual(f.state.outbox,[]);
  assert.equal(f.dialogs.length,0);
  assert.deepEqual(await f.drain(),[]);
  const offline=await fixture(t,{live:false});
  await offline.send(save(2));
  assert.equal(offline.dialogs.length,0);
  assert.deepEqual(await offline.drain(),[]);
  offline.stage(open(3));
  const frames=await offline.api.replay([packet([button])]);
  assert.equal(frames.frames[0].events[0].value.token,3);
  assert.equal(offline.dialogs.length,0);
});

test('declined delivery cannot reuse the original press on retry',async t=>{
  let accept=false;
  const f=await fixture(t,{onEvent:()=>accept});
  await assert.rejects(f.send(open(8)),/delivery declined/);
  assert.ok(f.app.waiting);
  assert.equal(f.dialogs.length,0);
  accept=true;
  await f.app.retry();
  assert.deepEqual(await f.drain(),[{token:8,result:{Err:'File action required'}}]);
  assert.equal(f.dialogs.length,0);
});

test('one gesture authorizes at most one dialog, including while already busy',async t=>{
  const f=await fixture(t);
  for(const events of [[],[{type:'Key',value:{...key.value,repeat:true}}],[{type:'Button',value:{down:false,button:0}}]]){
    await f.send(open(10),events);
    assert.deepEqual(await f.drain(),[{token:10,result:{Err:'File action required'}}]);
  }
  f.stage(open(11),save(12));
  await f.app.step(packet([key,button]));
  await f.send(open(13));
  const {cancel}=f.dialog();
  cancel.onclick(click);
  assert.deepEqual(await f.drain(),[
    {token:12,result:{Err:'File action required'}},
    {token:13,result:{Err:'File action required'}},
    {token:11,result:{Err:'File cancelled'}}
  ]);
  await f.send(open(14));
  f.dialog().control.oncancel();
  assert.deepEqual(await f.drain(),[{token:14,result:{Err:'File cancelled'}}]);
});

test('bad tokens, path suggestions and invalid bytes fail before any picker',async t=>{
  const f=await fixture(t);
  for(const token of [-1,4294967296n,'9',null]){
    await f.send(open(token));
    assert.equal(f.faults.at(-1).operation,'File');
  }
  assert.equal(f.faults.length,4);
  assert.deepEqual(await f.drain(8),Array(4).fill({operation:'File',message:'Invalid file token'}));
  for(const change of [{name:'../book.json'},{name:'C:\\book.json'},{operation:'delete'},
    {operation:'open',bytes:[1]},{bytes:[-1]},{bytes:[1.1]},{bytes:[256n]},{bytes:new Uint8Array(4194305)}]){
    await f.send({...save(19),...change});
    assert.deepEqual(await f.drain(),[{token:19,result:{Err:'Invalid file request'}}]);
  }
  assert.equal(f.dialogs.length,0);
});

test('reject oversized, truncated and unreadable selections without disclosing paths',async t=>{
  const f=await fixture(t);
  let reads=0;
  for(const [size,err] of [[4194305,'File exceeds 4 MiB'],[2,'Cannot read file'],[1,'Cannot read file']]){
    await f.send(open(21));
    const {control}=f.dialog();
    control.files=[{size,async arrayBuffer(){
      reads++;
      if(size===1)throw Error('/private/book');
      return new ArrayBuffer(1);
    }}];
    await control.onchange(click);
    assert.deepEqual(await f.drain(),[{token:21,result:{Err:err}}]);
  }
  assert.equal(reads,2);
});

test('cancellation, permission refusal and failed writes do not acknowledge a save',async t=>{
  const f=await fixture(t);
  const streams=[];
  for(const failure of ['AbortError','NotAllowedError','write','close']){
    f.env.showSaveFilePicker=async()=>{
      if(failure.endsWith('Error'))throw Object.assign(Error('/private/book'),{name:failure});
      return {createWritable:async()=>({
        async write(){streams.push('write');if(failure==='write')throw Error('disk');},
        async close(){streams.push('close');throw Error('disk');},
        async abort(){streams.push('abort');}
      })};
    };
    await f.send(save(22));
    await f.dialog().control.onclick(click);
    assert.deepEqual(await f.drain(),[{token:22,result:{
      Err:failure==='AbortError'?'File cancelled':'Cannot write file'}}]);
  }
  assert.deepEqual(streams,['write','abort','write','close','abort']);
});

test('fallback download preserves bytes but cannot promise persistence',async t=>{
  const f=await fixture(t);
  await f.send(save(35));
  await f.dialog().control.onclick(click);
  assert.deepEqual(f.downloads,[['world.inkwell','blob:local']]);
  assert.deepEqual(f.revoked,['blob:local']);
  assert.deepEqual([...new Uint8Array(await f.blobs[0].arrayBuffer())],[0,128,255]);
  assert.deepEqual(await f.drain(),[{token:35,result:{Err:'Download requested'}}]);
});

test('closing disposes the prompt and ignores late file selection',async t=>{
  const f=await fixture(t);
  await f.send(open(37));
  const {control}=f.dialog();
  let reads=0;
  control.files=[{size:1,arrayBuffer(){reads++;return new ArrayBuffer(1);}}];
  await f.app.close();
  await control.onchange(click);
  assert.equal(reads,0);
  assert.equal(f.dialogs.length,0);
});

test('closing during a write aborts instead of committing the stream',async t=>{
  const f=await fixture(t);
  const actions=[];
  let resume,started;
  const pending=new Promise(resolve=>{resume=resolve;});
  const writing=new Promise(resolve=>{started=resolve;});
  f.env.showSaveFilePicker=async()=>({createWritable:async()=>({
    write(){started();return pending;},async abort(){actions.push('abort');},async close(){actions.push('close');}
  })});
  await f.send(save(44));
  const operation=f.dialog().control.onclick(click);
  await writing;
  await f.app.close();
  assert.equal(f.dialogs.length,0);
  resume();
  await operation;
  assert.deepEqual(actions,['abort']);
});

test('round-trip preserves the imported payload and recorded completions replay without a picker',async t=>{
  const f=await fixture(t);
  const bytes=new TextEncoder().encode('{"format":"inkwell/world","name":"Café"}\n');
  await f.send(open(60));
  const {control}=f.dialog();
  control.files=[{size:bytes.length,arrayBuffer:()=>bytes.buffer}];
  await control.onchange(click);
  const [opened]=await f.drain();
  assert.deepEqual(opened,{token:60,result:{Ok:[...bytes]}});
  const output=[];
  f.env.showSaveFilePicker=async()=>({createWritable:async()=>({
    async write(chunk){output.push(...chunk);},async close(){}
  })});
  const exporting={...save(61),bytes:opened.result.Ok};
  await f.send(exporting);
  await f.dialog().control.onclick(click);
  const [saved]=await f.drain();
  assert.deepEqual(saved,{token:61,result:{Ok:[]}});
  assert.deepEqual(output,[...bytes]);

  const other=await fixture(t);
  other.stage(open(60));
  const playback=await other.api.replay([
    packet([key]),packet([{type:'Completion',value:opened}],1),packet([{type:'Completion',value:saved}],2)
  ]);
  assert.equal(playback.frames[0].events[0].value.operation,'open');
  assert.deepEqual(delivered(other.inputs[1]),[opened]);
  assert.deepEqual(delivered(other.inputs[2]),[saved]);
  assert.equal(other.dialogs.length,0);
});
