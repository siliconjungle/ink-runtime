import manifest from './manifest.mjs';
import {createModel} from './model-host.mjs';
import {AudioHost,BrowserStorage,connectInput} from './platform.mjs';
import {createDevice} from './device.mjs';
import {AssetStore} from './assets.mjs';
export {createModel,replay} from './model-host.mjs';

export async function createApplication(canvas,options={}) {
  const assets=options.assets??new AssetStore(),storage=options.storage??new BrowserStorage();
  // A successful model step can still have no picture, or fail to present.
  // Keep startup UI visible until the first real submission completes.
  let startup=options.live===false?undefined:options.onStartup;
  const queue=[];
  const start=performance.now();
  let input,device,model,raf,previous=null,running=false,closed=false,busy=null,overflow=false;
  let timer;
  function emit(type,value) {
    if(closed)return;
    if(queue.length>=4096){overflow=true;return;}
    queue.push({type,value,seconds:(performance.now()-start)/1000});
  }
  function fault(operation,message) {
    const detail={operation,message:String(message).slice(0,2048)};
    emit('Fault',detail);
    options.onFault?.(detail);
  }
  const audio=options.audio??new AudioHost(assets,emit);
  // An application can ask for optional timing using a committed typed
  // event. Replies use its completion token. Never start an observer on
  // discovery, on replay, or for applications that did not opt in.
  async function report(event){
    const v=event.value;
    if(options.live===false||v?.protocol!=='ink.frame.v1')return;
    if(v.operation==='save'){
      const {download}=await import('./frame-report.mjs');
      download(v,manifest.title);
      return;
    }
    const token=Number(v.token);
    if(!Number.isSafeInteger(token)||token<0||token>0xffffffff)return;
    const send=words=>emit('Completion',{token,result:{Ok:words}});
    if(v.operation==='probe'){
      const flag=new URLSearchParams(globalThis.location?.search??'').get('frame-report');
      send([1,0,Number(flag==='1'||flag==='')]);
    }else if(v.operation==='start'&&!timer){
      const {createTimer}=await import('./frame-report.mjs');
      if(!closed)timer=createTimer(device,send);
    }else if(v.operation==='stop'){
      timer?.close();
      timer=null;
    }
  }
  async function completion(action,work) {
    let result;
    try {result={Ok:Array.from(await work())};}
    catch(e){result={Err:String(e.message??e).slice(0,2048)};}
    emit('Completion',{token:action.token,result});
  }
  async function execute({type,value:v}) {
    switch(type) {
      case 'Upload': return device.upload(v);
      case 'Subview': return device.subview(v);
      case 'Title': document.title=v;return;
      case 'PointerLock':
        if(v && document.pointerLockElement!==canvas)return canvas.requestPointerLock();
        if(!v && document.pointerLockElement===canvas)return document.exitPointerLock();
        return;
      case 'CursorVisible':canvas.style.cursor=v?'':'none';return;
      case 'Play':return audio.play(v);
      case 'Stop':return audio.stop(v);
      case 'Volume':return audio.volume(v);
      case 'Store':return completion(v,async()=>{await storage.store(v.key,v.bytes);return [];});
      case 'Load':return completion(v,async()=>{
        const loaded=await storage.load(v.key);
        if(loaded.recovered)fault('Load','Restored prior storage generation');
        return loaded.bytes;
      });
      case 'Stream':return completion(v,()=>assets.stream(v.asset,v.offset,v.length));
      case 'Prefetch':await assets.acquire(v);emit('Asset',{name:v,resident:true});return;
      case 'Release':assets.release(v);emit('Asset',{name:v,resident:false});return;
      default:throw new Error('Unsupported application command '+type);
    }
  }
  function drain(){
    const events=[];
    let bytes=0;
    // Keep a batch below the Wasm input envelope even with large completions.
    for(const e of queue) {
      const weight=512+4*(e.value?.result?.Ok?.length??0)+6*(typeof e.value==='string'?e.value.length:e.value?.message?.length??0);
      if(events.length && bytes+weight>2_500_000)break;
      events.push(e);bytes+=weight;
    }
    queue.splice(0,events.length);
    if(overflow){overflow=false;fault('Input','Event queue overflow');}
    return events;
  }
  function pause(){running=false;cancelAnimationFrame(raf);previous=null;timer?.boundary();}
  async function advance(packet,retry=false) {
    if(closed||model.closed)throw new Error('Application has quit');
    if(busy)throw new Error('Application frame in progress');
    busy=retry?model.retry():model.step(packet);
    try{
      const result=await busy;
      if (result&&!result.present)await device.flush(false);
      if(model.closed)pause();
      return result;
    }finally{busy=null;}
  }
  function schedule(){if(running)raf=requestAnimationFrame(frame);}
  async function frame(time){
    if(!running||closed)return;
    try{
      input?.poll();
      const dt=previous===null?0:Math.max(0,(time-previous)/1000);
      previous=time;
      const sequence=Number(BigInt(model.version)&0xffffffffn);
      timer?.begin(time,sequence);
      const result=await advance({sequence,dt,events:drain()});
      timer?.finish(manifest.render_size.width,manifest.render_size.height,canvas);
      options.onFrame?.(result);
      if(model.closed){await close();return;}
      schedule();
    }catch(e){pause();fault('Step',e.message??e);}
  }
  function resume(){if(!running && !closed && !model.closed){running=true;schedule();}}
  function present(){
    const submitted=timer?timer.present():device.flush(true);
    if(!startup)return submitted;
    return Promise.resolve(submitted).then(()=>{
      const notify=startup;
      startup=undefined;
      notify?.('ready');
    });
  }
  async function close(){
    if(closed)return;
    closed=true;pause();timer?.close();timer=null;input?.close();
    if(busy)await busy.catch(()=>{});
    device?.close();model?.close();assets.close();
    await Promise.allSettled([audio.close(),storage.close()]);
  }
  try{
    if(options.live!==false)document.title=manifest.title;
    startup?.('assets');
    device=await createDevice(canvas,assets,{api:options.api,onBuffersReady:()=>startup?.('graphics'),onDevice:available=>{
      timer?.boundary();emit('Device',available);
    },onFault:fault});
    const accept=options.onEvent??(event=>canvas.dispatchEvent(new CustomEvent('ink-event',{detail:event,cancelable:true})));
    const onEvent=async event=>{
      if(await accept(event)===false)return false;
      if(event.value?.protocol==='ink.frame.v1'){
        try{await report(event);}catch(e){fault('FrameReport',e.message??e);}
      }
    };
    startup?.('model');
    model=await createModel({snapshot:options.snapshot,execute,onEvent,onFault:fault,
      present,read:options.read});
    if(options.live!==false)input=connectInput(canvas,emit,audio,fault);
    if(options.autostart!==false && options.live!==false)resume();
  }catch(e){await close();throw e;}
  return Object.freeze({
    pause,resume,requestClose(){emit('Close');},close,emit,device,
    get closed(){return closed||model.closed;},
    get waiting(){return model.waiting;},
    checkpoint:()=>model.checkpoint(),
    retry:()=>advance(null,true),
    step:packet=>advance(packet),
    tick(dt=0){if(running||busy)throw new Error('Pause before manual ticking');
      input?.poll();return advance({sequence:Number(BigInt(model.version)&0xffffffffn),dt,events:drain()});},
  });
}
