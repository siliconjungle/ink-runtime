// node --test tests/application-frame-report.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createTimer,observeUploads,asTrace,html} from '../hosts/application/web/frame-report.mjs';

function page() {
  const handlers=new Set();
  return {hidden:false,handlers,addEventListener(name,fn){handlers.add(fn);},
    removeEventListener(name,fn){handlers.delete(fn);},
    set(hidden){this.hidden=hidden;for(const f of handlers)f();}};
}

function webgl() {
  const proto={bufferData(){this.calls++;},bufferSubData(){this.calls++;}};
  const gl=Object.assign(Object.create(proto),{
    calls:0,RED:1,UNSIGNED_BYTE:2,CURRENT_QUERY:3,QUERY_RESULT_AVAILABLE:4,QUERY_RESULT:5,
    texSubImage2D(){this.calls++;},timers:[],disjoint:false,
    getExtension(name){
      assert.equal(name,'EXT_disjoint_timer_query_webgl2');
      return {TIME_ELAPSED_EXT:10,GPU_DISJOINT_EXT:11};
    },
    getQuery(target,param){assert.equal(param,this.CURRENT_QUERY);return this.open;},
    createQuery(){const q={ready:false,ns:4500000};this.timers.push(q);return q;},
    beginQuery(target,q){assert(!this.open);this.open=q;},
    endQuery(){assert(this.open);this.open=null;},
    getParameter(){return this.disjoint;},
    getQueryParameter(q,key){
      assert(!q.deleted);
      if(key===this.QUERY_RESULT_AVAILABLE)return q.ready;
      assert(q.ready);return q.ns;
    },
    deleteQuery(q){assert(!q.deleted);q.deleted=true;},
  });
  return gl;
}

function live() {
  const doc=page(),sent=[],canvas={width:1800,height:1000};
  const device={available:true,api:'webgl2',hardware:webgl(),
    async flush(){this.hardware.bufferSubData(0,0,new Uint8Array(4));}};
  let clock=0;
  const timer=createTimer(device,data=>sent.push(data),()=>clock,doc);
  const draw=async(time,seq)=>{
    timer.begin(time,seq);
    clock+=3;await timer.present();
    timer.finish(900,500,canvas);
  };
  return {doc,device,timer,sent,draw};
}

test('WebGL counts typed subranges and one-channel tiles and restores own and inherited methods',()=>{
  const gl=webgl(),original=gl.texSubImage2D;
  const row=new Array(20).fill(0);
  const off=observeUploads(gl,false,()=>row,()=>0);
  gl.bufferData(0,new Float32Array(20),1,2,8);
  gl.bufferSubData(0,8,new Uint8Array(6),2);
  gl.texSubImage2D(0,0,0,0,7,8,gl.RED,gl.UNSIGNED_BYTE,new Uint8Array(56));
  off();
  assert.equal(row[13],32+4+56);
  assert.equal(gl.calls,3);
  assert.equal(gl.texSubImage2D,original);
  assert(!Object.hasOwn(gl,'bufferData'));
});

test('GPU results are delivered to the submitting sequence even after new callbacks',async()=>{
  const {draw,device,timer,sent}=live();
  await draw(100.25,17);
  await draw(380.25,18);
  const [first]=device.hardware.timers;
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].slice(0,14),[1,2,17,100,250,280000,3000,0,2,900,500,1800,1000,4]);
  first.ready=true;
  await draw(396.25,19);
  assert.deepEqual(sent[1].slice(0,6),[1,2,18,380,250,16000]);
  assert.deepEqual(sent[2],[1,3,17,4500]);
  device.hardware.disjoint=true;
  device.hardware.timers[1].ready=true;
  await draw(410.25,20);
  assert.equal(sent.filter(x=>x[1]===3).length,1);
  timer.close();
  assert(device.hardware.timers.every(q=>q.deleted));
});

test('hidden intervals, pause boundaries and device loss drop unfinished work and rebind on return',async()=>{
  const {draw,timer,sent,device,doc}=live();
  const old=device.hardware;
  await draw(0,11);doc.set(true);
  assert(!Object.hasOwn(old,'bufferSubData'));
  assert(old.timers[0].deleted);
  doc.set(false);await draw(59000,12);timer.boundary();
  await draw(120000,13);
  device.available=false;timer.boundary();
  device.hardware=webgl();device.available=true;
  await draw(180000,14);await draw(180018,15);
  assert.deepEqual(sent.filter(q=>q[1]===2).map(q=>[q[2],q[5]]),[[14,18000]]);
  assert(old.timers.every(q=>q.deleted));assert(!Object.hasOwn(old,'bufferSubData'));
  timer.close();timer.close();
  assert.equal(doc.handlers.size,0);
  assert(!Object.hasOwn(device.hardware,'bufferSubData'));
  assert(device.hardware.timers.every(q=>q.deleted));
});

test('closing during presentation or before the first frame leaves no query or observer behind',async()=>{
  for(const early of [true,false]){
    const {timer,sent,device,doc}=live();
    const gl=device.hardware;
    let release;
    if(!early){
      device.flush=()=>new Promise(resolve=>{release=resolve;});
      timer.begin(500,9);
      const busy=timer.present();
      timer.close();release();await busy;
      timer.finish(1,1,{width:1,height:1});
    }else timer.close();
    assert(!gl.open);
    assert(gl.timers.every(q=>q.deleted));
    assert(!Object.hasOwn(gl,'bufferSubData'));
    assert.equal(doc.handlers.size,0);
    assert.deepEqual(sent,[]);
  }
});

test('WebGPU uses the written subrange and never substitutes queue delays for a GPU query',async()=>{
  const sent=[],doc=page(),queue={writeBuffer(){}},original=queue.writeBuffer;
  const device={api:'webgpu',available:true,hardware:{queue},
    async flush(){queue.writeBuffer({},0,new Uint32Array(10),3,4);}};
  const timer=createTimer(device,row=>sent.push(row),()=>0,doc);
  for(const seq of [0,1]){
    timer.begin(10+seq*18,seq);await timer.present();timer.finish(1,1,{width:1,height:1});
  }
  timer.close();
  assert.equal(queue.writeBuffer,original);
  assert.equal(sent.length,1);
  assert.equal(sent[0][8],1);assert.equal(sent[0][13],16);
});

test('revoked or blocked query support keeps the application clock and uploads available',async()=>{
  for(const failed of ['getExtension','getQueryParameter']){
    const {draw,device,timer,sent}=live();
    device.hardware[failed]=()=>{throw new Error('Timer unavailable');};
    await draw(0,16);await draw(12,17);await draw(24,18);
    timer.close();
    assert.deepEqual(sent.map(r=>[r[1],r[2],r[5],r[13]]),[[2,16,12000,4],[2,17,12000,4]]);
    assert(device.hardware.timers.every(q=>q.deleted));
  }
});

test('standalone HTML escapes authored text in the viewer and embedded report and retains post-load rows',()=>{
  const name='Castle </script><b>day</b>';
  const row={id:8,sequence:17,start:12.5,segment:1,initial:false,area:name,biome:'meadow',
    art:[900,500],output:[1800,1000],backend:'WebGPU',interval:280000,update:3000,draw:5000,
    gpu:[],uploadBytes:92,marks:[{name,count:1,us:125,bytes:0}]};
  const all={count:2,sampleSize:1,median:280000,p95:280000,p99:280000,peak:280000,worst:[row]};
  const data={capacity:1,keep:1,initial:1,recent:[row],all,loaded:[{...all,count:1}]};
  const trace=asTrace(data);
  const page=html(trace,name);
  assert(!page.includes(name));
  assert(page.includes('Castle &lt;/script&gt;'));
  const report=JSON.parse(page.match(/id="trace">([^<]+)<\/script>/)[1]);
  assert.deepEqual(report,trace);
  assert.equal(report.worst[0].area,name);
  assert.equal(report.worst[0].gpu,null);
  assert.equal(report.worst[0].cpu,8);
  assert.equal(report.peak,280);assert.equal(report.postLoad.count,1);
  assert.match(page,/id="omit"/);
  assert.match(page,/id="loaded"/);
  assert.doesNotMatch(html(asTrace({...data,loaded:[]})),/id="omit"/);
});

test('a live application negotiates timing without loading observers and can stop, restart and quit',async()=>{
  const wire=await readFile(new URL('../hosts/application/web/application.mjs',import.meta.url),'utf8');
  // Exercise the application loop with a local clock and a model double
  // that sends the same committed control events as the Ink program.
  const body=wire.replace(/^import .*;$/gm,'').replace(/^export \{.*;$/gm,'')
    .replace('export async function createApplication','async function createApplication')
    .replaceAll("import('./frame-report.mjs')","loadTiming()");
  const make=new Function('manifest','createModel','createDevice','connectInput','requestAnimationFrame',
    'cancelAnimationFrame','loadTiming','document','globalThis',body+'\nreturn createApplication;');
  for(const flag of ['', '?frame-report=0','?frame-report','?frame-report=1']){
    const doc=page(),packets=[],errors=[];
    let frame,command,imports=0;
    const queue={writeBuffer(){}},original=queue.writeBuffer;
    const device={available:true,api:'webgpu',hardware:{queue},close(){},
      async flush(){queue.writeBuffer({},0,new Uint32Array(2));}};
    const load=()=>{imports++;return {createTimer:(d,send)=>createTimer(d,send,()=>10,doc)};};
    const model=async({onEvent,present})=>({
      version:0,close(){},
      async step(packet){
        packets.push(packet.events);
        if(command)await onEvent({channel:'FrameTiming',value:{protocol:'ink.frame.v1',operation:command,token:52}});
        this.version++;
        await present();
        return {present:true};
      },
    });
    const stub={poll(){},close(){}};
    const create=make({title:'Test',render_size:{width:960,height:540}},model,()=>device,()=>stub,
      cb=>{frame=cb;},()=>{},load,doc,{location:{search:flag}});
    const app=await create({width:1280,height:720},{assets:stub,audio:stub,storage:stub,onEvent:()=>true,onFault:e=>errors.push(e)});
    const run=async(t,op='')=>{command=op;await frame(t);};
    await run(0,'probe');await run(8);
    assert.deepEqual(packets[1][0].value,{token:52,result:{Ok:[1,0,Number(flag==='?frame-report'||flag==='?frame-report=1')]}});
    assert.equal(imports,0);assert.equal(doc.handlers.size,0);
    await run(16,'start');await run(24);await run(80);
    assert.notEqual(queue.writeBuffer,original);
    assert.equal(packets[4][0].value.result.Ok[2],3);
    assert.equal(packets[4][0].value.result.Ok[5],56000);
    await run(88,'stop');await run(9800);
    assert.equal(queue.writeBuffer,original);assert.equal(doc.handlers.size,0);
    assert.deepEqual(packets[6],[]);
    await run(9808,'start');await run(9816);
    assert.equal(imports,2);assert.notEqual(queue.writeBuffer,original);
    assert.deepEqual(packets[8],[]);
    await app.close();
    assert.equal(queue.writeBuffer,original);assert.equal(doc.handlers.size,0);
    assert.deepEqual(errors,[]);
  }
});
