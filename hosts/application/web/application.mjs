import manifest from './manifest.mjs';
import {createModel} from './model-host.mjs';
import {AudioHost,BrowserStorage,connectInput} from './platform.mjs';
import {createDevice} from './device.mjs';
import {AssetStore} from './assets.mjs';
export {createModel,replay} from './model-host.mjs';

// The canvas remains the input target. Attach a description only after
// the first live focus event, without replacing the embedder's own labels.
let focusId=0;
function focusChannel(canvas) {
  const doc=canvas.ownerDocument;
  const status=doc.createElement('div');
  do {status.id='ink-focus-'+(++focusId);} while(doc.getElementById(status.id));
  status.setAttribute('role','status');
  status.setAttribute('aria-live','polite');
  status.setAttribute('aria-atomic','true');
  status.style.cssText='position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;pointer-events:none';
  canvas.after(status);
  let previous='',scheduled;
  function link(active) {
    const attr='aria-describedby';
    const ids=(canvas.getAttribute(attr)??'').split(/\s+/).filter(Boolean);
    if(ids.includes(status.id)===active)return;
    const next=active?[...ids,status.id]:ids.filter(id=>id!==status.id);
    if(next.length)canvas.setAttribute(attr,next.join(' '));
    else canvas.removeAttribute(attr);
  }
  function update(controls) {
    const lines=[];
    for(const item of controls) {
      if(!item) return;
      const {surface,role,label,value,hint,seat,position,total}=item;
      if(![surface,role,label,value,hint].every(x=>typeof x==='string')||!label||
         ![seat,position,total].every(x=>Number.isInteger(x)&&x>=0&&x<=0xffffffff))return;
      const player=seat||controls.length>1?'Player '+(seat+1):'';
      const order=position&&total>1?position+' of '+total:'';
      lines.push([player,surface,label,role,value,order,hint].filter(Boolean).join(', '));
    }
    const text=lines.join('. ');
    if(text===previous)return;
    previous=text;
    cancelAnimationFrame(scheduled);
    if(!text){status.textContent='';link(false);return;}
    // Give the empty live region a rendering opportunity before filling it.
    // Superseded or dismissed controls must never be spoken later.
    scheduled=requestAnimationFrame(()=>{
      status.textContent=text;
      link(true);
    });
  }
  return {update,close(){cancelAnimationFrame(scheduled);link(false);status.remove();}};
}

// ink.files.v1 carries bytes, never a filesystem handle. The dialog supplies
// a fresh trusted activation even when a long model step consumed the first.
function fileRequest(canvas,v,finish) {
  const integer=n=>typeof n==='bigint'?Number(n):n;
  const save=v.operation==='save',bytes=v.bytes,max=4*1024*1024;
  if((!save&&v.operation!=='open')||typeof v.name!=='string'||
     !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.[a-zA-Z0-9]{1,12}$/.test(v.name)||
     !(Array.isArray(bytes)||bytes instanceof Uint32Array||bytes instanceof Uint8Array)||bytes.length>max||(!save&&bytes.length)||
     !bytes.every(n=>Number.isInteger(integer(n))&&n>=0&&n<=255)) {
    finish({Err:'Invalid file request'});
    return;
  }
  const dialog=document.createElement('dialog'),cancel=document.createElement('button');
  const choose=document.createElement(save?'button':'input');
  const prompt=document.createElement('p');
  const includeName=!save&&v.includeName===true;
  prompt.textContent=save?'Export '+v.name+' ('+bytes.length+' bytes)?':
    includeName?'Open a file and share its name (up to 4 MiB)':'Open a file (up to 4 MiB)';
  cancel.textContent='Cancel';
  dialog.append(prompt,choose,cancel);
  const close=()=>{
    dialog.close();
    dialog.remove();
    if(canvas.isConnected)canvas.focus({preventScroll:true});
  };
  let ended=false;
  function done(result){
    if(ended)return;
    ended=true;
    close();
    finish(result);
  }
  function start(){
    choose.disabled=cancel.disabled=true;
    dialog.oncancel=e=>e.preventDefault();
  }
  cancel.onclick=dialog.oncancel=e=>{e.preventDefault();done({Err:'File cancelled'});};
  if(save){
    choose.textContent=typeof globalThis.showSaveFilePicker==='function'?'Save as…':'Download';
    choose.onclick=async e=>{
      if(!e.isTrusted||ended||choose.disabled)return;
      start();
      try {
        const data=Uint8Array.from(bytes,Number);
        if(typeof globalThis.showSaveFilePicker!=='function'){
          const a=document.createElement('a');
          a.href=URL.createObjectURL(new Blob([data],{type:'application/octet-stream'}));
          a.download=v.name;
          try{a.click();}finally{setTimeout(()=>URL.revokeObjectURL(a.href),6000);}
          // A download has no confirmation of a successful write.
          return done({Err:'Download requested'});
        }
        const handle=await globalThis.showSaveFilePicker({suggestedName:v.name});
        if(ended)return;
        const file=await handle.createWritable();
        try {
          if(ended){await file.abort();return;}
          await file.write(data);
          if(ended){await file.abort();return;}
          await file.close();
        }catch(error){await file.abort().catch(()=>{});throw error;}
        done({Ok:[]});
      }catch(error){done({Err:error.name==='AbortError'?'File cancelled':'Cannot write file'});}
    };
  }else{
    choose.type='file';
    choose.oncancel=()=>done({Err:'File cancelled'});
    choose.onchange=async e=>{
      if(!e.isTrusted||ended||choose.disabled)return;
      start();
      try {
        const file=choose.files[0];
        if(!file)return done({Err:'File cancelled'});
        if(file.size>max)return done({Err:'File exceeds 4 MiB'});
        const data=new Uint8Array(await file.arrayBuffer());
        if(data.length!==file.size)return done({Err:'Cannot read file'});
        // Only an explicit request may see the basename. FIL1 cannot
        // collide with unframed byte replies from an older host.
        const name=includeName?file.name:'';
        if(typeof name==='string'&&name.length&&name.length<=1024&&name!=='.'&&name!=='..'&&
            !/[\x00-\x1f\x7f/\\]/.test(name)){
          const utf=new TextEncoder().encode(name);
          if(utf.length<=1024){
            const words=[0x314c4946,utf.length,data.length,...utf];
            for(let i=0;i<data.length;i+=4){
              words.push((data[i]|data[i+1]<<8|data[i+2]<<16|data[i+3]<<24)>>>0);
            }
            return done({Ok:words});
          }
        }
        done({Ok:Array.from(data)});
      }catch{done({Err:'Cannot read file'});}
    };
  }
  document.body.append(dialog);
  try{dialog.showModal();}catch(error){dialog.remove();throw error;}
  return ()=>{ended=true;close();};
}

export async function createApplication(canvas,options={}) {
  const assets=options.assets??new AssetStore(),storage=options.storage??new BrowserStorage();
  // A successful model step can still have no picture, or fail to present.
  // Keep startup UI visible until the first real submission completes.
  let startup=options.live===false?undefined:options.onStartup;
  const queue=[];
  const start=performance.now();
  let input,device,model,raf,previous=null,running=false,closed=false,busy=null,overflow=false;
  let timer,focus,cancelFile,suspended=false;
  let scaleToken,reportedScale;
  function emit(type,value) {
    if(closed)return;
    if(queue.length>=4096){overflow=true;return;}
    queue.push({type,value,seconds:(performance.now()-start)/1000});
  }
  function fault(operation,message) {
    const detail={operation,message:String(message).slice(0,2048)};
    emit('Fault',detail);
    options.onFault?.(detail);
    if((operation==='Present'||operation==='Device')&&options.presentationTimeoutMs&&!closed){
      const restart=running;
      pause();
      suspended=true;
      if(operation==='Present'&&device?.stalled)options.onStall?.(async()=>{
        if(closed||!device.stalled)throw new Error('Presentation retry unavailable');
        if(!await device.redraw()||closed)throw new Error('Could not restore display');
        ready();
        suspended=false;
        if(restart)resume();
      });
    }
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
    // Browser zoom and monitor changes do not necessarily resize the canvas.
    // Only feed a live application that requested physical pixel density.
    if(scaleToken!==undefined&&queue.length<4096){
      const ratio=canvas.ownerDocument?.defaultView?.devicePixelRatio??globalThis.devicePixelRatio;
      const scale=Number.isFinite(ratio)&&ratio>0&&ratio<=64?Math.max(1,Math.round(ratio*65536)):65536;
      if(scale!==reportedScale){
        emit('Completion',{token:scaleToken,result:{Ok:[scale]}});
        reportedScale=scale;
      }
    }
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
    if(suspended)throw new Error('Presentation suspended');
    if(busy)throw new Error('Application frame in progress');
    busy=retry?model.retry():model.step(packet);
    try{
      const result=await busy;
      if(options.live!==false&&!closed&&!model.closed&&result?.events?.length){
        let gesture=packet?.events?.some(e=>(e.type==='Key'||e.type==='Button')&&e.value?.down===true&&!e.value.repeat);
        for(const {value:v} of result.events){
          if(v?.protocol!=='ink.files.v1')continue;
          const token=typeof v.token==='bigint'?Number(v.token):v.token;
          if(!Number.isInteger(token)||token<0||token>0xffffffff){fault('File','Invalid file token');continue;}
          const reply=result=>emit('Completion',{token,result});
          if(cancelFile||!gesture){reply({Err:'File action required'});continue;}
          gesture=false;
          try{
            cancelFile=fileRequest(canvas,v,result=>{cancelFile=null;reply(result);});
          }catch{reply({Err:'File picker unavailable'});}
        }
      }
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
      if(timer){
        const size=device.resolution??manifest.render_size;
        timer.finish(size.width,size.height,canvas);
      }
      options.onFrame?.(result);
      if(model.closed){await close();return;}
      schedule();
    }catch(e){pause();fault('Step',e.message??e);}
  }
  function resume(){if(!suspended&&!running && !closed && !model.closed){running=true;schedule();}}
  function ready(){
    const notify=startup;
    startup=undefined;
    notify?.('ready');
  }
  function present(){
    const submitted=timer?timer.present():device.flush(true);
    if(!startup)return submitted;
    return Promise.resolve(submitted).then(drawn=>{
      if(drawn===false||closed)return;
      ready();
    });
  }
  async function close(){
    if(closed)return;
    cancelFile?.();cancelFile=null;
    closed=true;pause();timer?.close();timer=null;input?.close();
    if(busy)await busy.catch(()=>{});
    focus?.close();
    device?.close();model?.close();assets.close();
    await Promise.allSettled([audio.close(),storage.close()]);
  }
  try{
    if(options.live!==false)document.title=manifest.title;
    startup?.('assets');
    device=await createDevice(canvas,assets,{api:options.api,presentationTimeoutMs:options.presentationTimeoutMs,
      onBuffersReady:()=>startup?.('graphics'),onDevice:available=>{
      previous=null;timer?.boundary();emit('Device',available);
    },onFault:fault});
    const accept=options.onEvent??(event=>canvas.dispatchEvent(new CustomEvent('ink-event',{detail:event,cancelable:true})));
    const onEvent=async event=>{
      if(await accept(event)===false)return false;
      if(event.value?.protocol==='ink.resolution.v1'){
        try{
          device.requestResolution(event.value);
          const raw=event.value.scaleToken;
          const token=typeof raw==='bigint'?Number(raw):raw;
          if(options.live!==false&&Number.isInteger(token)&&token>=0&&token<=0xffffffff&&token!==scaleToken){
            scaleToken=token;
            reportedScale=undefined;
          }
        }catch(e){fault('Resolution',e.message??e);}
      }
      if(!closed && options.live!==false && event.value?.protocol==='ink.focus.v1' &&
         Array.isArray(event.value.controls)){
        try{
          focus??=focusChannel(canvas);
          focus.update(event.value.controls);
        }catch(e){fault('Accessibility',e.message??e);}
      }
      if(event.value?.protocol==='ink.frame.v1'){
        try{await report(event);}catch(e){fault('FrameReport',e.message??e);}
      }
    };
    startup?.('model');
    model=await createModel({snapshot:options.snapshot,execute,onEvent,onFault:fault,
      present,read:options.read});
    if(options.live!==false)input=connectInput(canvas,(type,value)=>{
      // Keep releases and focus changes so controls cannot stick on resume.
      if(!suspended||type==='Focus'||type==='Visible'||type==='Close'||value?.down===false)emit(type,value);
    },audio,fault);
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
