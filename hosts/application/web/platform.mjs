import {pollPads} from './gamepad.mjs';
export {pollPads};
import manifest from './manifest.mjs';
import {digest} from './assets.mjs';

const keyPattern=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;
// Per stored record, independent of texture and asset streaming chunk sizes.
export const storageBytes=4*1024*1024;
export function checkKey(key) {
  if(!keyPattern.test(key)||key.includes('..')) throw new Error('Invalid storage key');
}
function asBytes(values) {
  if(values.length>storageBytes || !values.every(n=>Number.isInteger(n)&&n>=0&&n<=255))throw new Error('Expected up to '+storageBytes+' bytes');
  return new Uint8Array(values);
}
// A stored null or undefined is corruption, not permission to create a key.
// A cursor distinguishes those records from a genuinely absent key.
const absent=Symbol('absent');
function read(db,key,guarded=false) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('records','readonly');
    const store=tx.objectStore('records');
    const req=guarded?store.openCursor(key):store.get(key);
    let value;
    req.onsuccess=()=>{value=guarded?(req.result?req.result.value:absent):req.result??null;};
    tx.oncomplete=()=>resolve(value);
    tx.onabort=()=>reject(tx.error??new Error('Load aborted'));
  });
}
function sameSlot(a,b) {
  if(a===b)return true;
  if(a?.hash!==b?.hash)return false;
  const x=a?.bytes,y=b?.bytes;
  if(!(x instanceof Uint8Array))return !(y instanceof Uint8Array);
  if(!(y instanceof Uint8Array)||x.length!==y.length)return false;
  for(let i=0;i<x.length;i++)if(x[i]!==y[i])return false;
  return true;
}
// Recheck the bytes hashed outside the transaction, including legacy rows
// without a revision and a possibly damaged head above a recovered save.
function unchanged(cursor,old) {
  if(!cursor||old===absent)return !cursor&&old===absent;
  const row=cursor.value;
  return row?.revision===old.revision&&sameSlot(row?.current,old.current)&&sameSlot(row?.previous,old.previous);
}
// The browser serializes read-write transactions. Check the generation inside
// that transaction, after hashing outside it so auto-commit cannot split a save.
function replace(db,key,old,next,guarded=false) {
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('records','readwrite',{durability:'strict'});
    const store=tx.objectStore('records');
    const request=guarded?store.openCursor(key):store.get(key);
    let replaced=false;
    request.onsuccess=()=>{
      const same=guarded ? unchanged(request.result,old)
        : (request.result?.revision??null)===(old?.revision??null);
      if(!same)return;
      replaced=true;store.put(next,key);
    };
    tx.oncomplete=()=>resolve(replaced);
    tx.onabort=()=>reject(tx.error??new Error('Store aborted'));
  });
}
async function valid(record) {
  return record?.bytes instanceof Uint8Array && record.bytes.length<=storageBytes && record.hash===await digest(record.bytes);
}
async function observed(row) {
  if(row===absent)return {stamp:null,slot:null};
  const revision=row?.revision;
  if(revision!==undefined&&(typeof revision!=='string'||!revision))return null;
  const recovered=!(await valid(row?.current));
  if(recovered&&!await valid(row?.previous))return null;
  const slot=recovered?row.previous:row.current;
  return {stamp:JSON.stringify([revision,recovered,slot.hash]),slot,recovered};
}
export class BrowserStorage {
  // Session-local stamps only. Never keep the full save between calls.
  #observations=new Map((manifest.guarded_storage??[]).map(key=>[key,undefined]));
  #open; #closed=false;
  async database() {
    if(this.#closed)throw new Error('Closed storage');
    if(!this.#open)this.#open=new Promise((resolve,reject)=>{
      const request=indexedDB.open('ink-app-v1:'+manifest.id,1);
      request.onupgradeneeded=()=>request.result.createObjectStore('records');
      request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();this.#open=null;};resolve(db);};
      request.onerror=()=>reject(request.error);
      request.onblocked=()=>reject(new Error('Storage upgrade is blocked'));
    });
    try{return await this.#open;}catch(e){this.#open=null;throw e;}
  }
  async store(key,values) {
    checkKey(key);
    const guarded=this.#observations.has(key),expected=this.#observations.get(key);
    if(guarded&&expected===undefined)throw new Error('stale checkpoint');
    const bytes=asBytes(values),current={hash:await digest(bytes),bytes};
    const db=await this.database();
    if(guarded){
      const old=await read(db,key,true),base=await observed(old);
      if(!base||base.stamp!==expected)throw new Error('stale checkpoint');
      const revision=crypto.randomUUID();
      if(!await replace(db,key,old,{current,previous:base.slot,revision},true))throw new Error('stale checkpoint');
      this.#observations.set(key,JSON.stringify([revision,false,current.hash]));
      return;
    }
    for(let i=0;i<8;i++){
      const old=await read(db,key);
      const previous=await valid(old?.current)?old.current:await valid(old?.previous)?old.previous:null;
      const revision=crypto.randomUUID();
      if(await replace(db,key,old,{current,previous,revision}))return;
    }
    throw new Error('Storage write conflict');
  }
  async load(key,{previous=false}={}) {
    checkKey(key);
    if(this.#observations.has(key)){
      this.#observations.set(key,undefined);
      const record=await read(await this.database(),key,true);
      const base=await observed(record);
      if(!base)throw new Error('No valid storage generation');
      // Explicit history browsing must not authorize overwriting a newer head.
      if(!previous)this.#observations.set(key,base.stamp);
      if(record===absent)throw new Error('Storage key not found');
      if(!previous)return {bytes:base.slot.bytes,recovered:base.recovered};
      if(await valid(record.previous))return {bytes:record.previous.bytes,recovered:true};
      throw new Error('No valid storage generation');
    }
    const record=await read(await this.database(),key);
    if(!previous && await valid(record?.current))return {bytes:record.current.bytes,recovered:false};
    if(await valid(record?.previous))return {bytes:record.previous.bytes,recovered:true};
    throw new Error(record?'No valid storage generation':'Storage key not found');
  }
  async close(){this.#closed=true;(await this.#open)?.close();}
}

// The compiler has already checked these narrowly specified PCM16 WAVs.
// Decode the declared rate directly, independent of browser codec availability.
export function decodePcm(context,bytes) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  let channels,rate,start,length;
  for(let p=12;p<bytes.length;) {
    const id=view.getUint32(p,false),size=view.getUint32(p+4,true);p+=8;
    if(id===0x666d7420){channels=view.getUint16(p+2,true);rate=view.getUint32(p+4,true);}
    if(id===0x64617461){start=p;length=size;}
    p+=size+(size%2);
  }
  if(!start || ![1,2].includes(channels) || !length || length%(2*channels))throw new Error('Invalid PCM asset');
  const out=context.createBuffer(channels,length/(2*channels),rate);
  for(let c=0;c<channels;c++) {
    const samples=out.getChannelData(c);
    for(let n=0;n<samples.length;n++)samples[n]=view.getInt16(start+2*(channels*n+c),true)/32768;
  }
  return out;
}
function gain(value) {
  if(!Number.isFinite(value)||value<0||value>1)throw new Error('Invalid audio gain');
  return value;
}
export class AudioHost {
  #context; #voices=new Map(); #assets; #emit; #closed=false;
  constructor(assets,emit,context){this.#context=context;this.#assets=assets;this.#emit=emit;}
  get context(){
    if(this.#closed)throw new Error('Closed audio host');
    if(!this.#context||this.#context.state==='closed')this.#context=new AudioContext();
    return this.#context;
  }
  async resume(){if(this.#context?.state==='suspended')await this.#context.resume();}
  async play({id,asset,gain:volume,looping}) {
    gain(volume);
    if(!this.#voices.has(id)&&this.#voices.size>=32)throw new Error('Audio voice limit reached');
    const bytes=await this.#assets.acquire(asset,'audio');
    const context=this.context;
    const buffer=decodePcm(context,bytes);
    this.stop(id);
    const source=context.createBufferSource(),amp=context.createGain();
    source.buffer=buffer;source.loop=looping;amp.gain.value=volume;
    source.connect(amp);amp.connect(context.destination);
    source.onended=()=>{
      if(this.#voices.get(id)?.source===source){
        this.#voices.delete(id);source.disconnect();amp.disconnect();this.#emit('AudioEnded',id);
      }
    };
    this.#voices.set(id,{source,amp,asset});
    try{source.start();}catch(e){this.stop(id);throw e;}
  }
  volume({id,gain:value}) {
    const voice=this.#voices.get(id);if(!voice)throw new Error('Unknown audio voice');
    voice.amp.gain.value=gain(value);
  }
  stop(id) {
    const voice=this.#voices.get(id);if(!voice)return;
    this.#voices.delete(id);voice.source.onended=null;
    voice.source.stop();voice.source.disconnect();voice.amp.disconnect();
  }
  async close(){if(this.#closed)return;for(const id of this.#voices.keys())this.stop(id);this.#closed=true;if(this.#context?.state!=='closed')await this.#context?.close?.();}
}

export function connectInput(canvas,emit,audio,fault) {
  const abort=new AbortController(),pads=new Map(),signal=abort.signal;
  // Let a focused application reserve plain function keys without
  // stealing tab navigation or the browser's modified shortcuts.
  const functionKeys=new Set((canvas.dataset?.inkFunctionKeys??'').split(/\s+/)
    .filter(code=>/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)));
  const listen=(object,name,callback,options={})=>object.addEventListener(name,callback,{signal,...options});
  const position=e=>{
    const b=canvas.getBoundingClientRect();return {x:e.clientX-b.left,y:e.clientY-b.top};
  };
  const resize=()=>emit('Resize',{width:Math.round(canvas.clientWidth),height:Math.round(canvas.clientHeight)});
  const lock=()=>emit('PointerLocked',document.pointerLockElement===canvas);
  const unlockAudio=()=>audio.resume().catch(e=>fault('Audio',e.message));
  const button=(e,down)=>{
    // A tap can start or end without a corresponding pointermove. Preserve the
    // motion stream while giving each button edge its current logical position.
    if(document.pointerLockElement!==canvas)
      emit('Pointer',{position:{Some:position(e)},delta:{x:0,y:0}});
    emit('Button',{button:e.button,down});
  };
  listen(canvas,'pointerdown',e=>{
    canvas.focus({preventScroll:true});unlockAudio();
    if(document.pointerLockElement!==canvas)try{canvas.setPointerCapture(e.pointerId);}catch{}
    button(e,true);
  });
  listen(canvas,'pointerup',e=>button(e,false));
  listen(canvas,'pointercancel',()=>emit('Focus',false));
  listen(canvas,'pointermove',e=>emit('Pointer',{position:document.pointerLockElement===canvas?{None:null}:{Some:position(e)},delta:{x:e.movementX,y:e.movementY}}));
  listen(canvas,'wheel',e=>{e.preventDefault();emit('Wheel',{x:e.deltaX,y:e.deltaY,mode:e.deltaMode});},{passive:false});
  listen(canvas,'contextmenu',e=>e.preventDefault());
  listen(canvas,'keydown',e=>{
    unlockAudio();
    emit('Key',{code:e.code,down:true,repeat:e.repeat});
    if(!e.isComposing&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&[...e.key].length===1)emit('Text',e.key);
    if(!e.ctrlKey&&!e.metaKey&&['Space','ArrowRight','ArrowLeft','ArrowUp','ArrowDown'].includes(e.code)) e.preventDefault();
    if(!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&!e.isComposing&&functionKeys.has(e.code))e.preventDefault();
  });
  listen(canvas,'compositionend',e=>{if(e.data)emit('Text',e.data);});
  listen(canvas,'keyup',e=>emit('Key',{code:e.code,down:false,repeat:false}));
  listen(canvas,'focus',()=>emit('Focus',true));
  listen(canvas,'blur',()=>emit('Focus',false));
  listen(window,'blur',()=>{emit('Focus',false);pollPads(pads,[],emit);});
  listen(window,'focus',()=>emit('Focus',document.activeElement===canvas));
  listen(document,'visibilitychange',()=>{
    emit('Visible',!document.hidden);
    if(document.hidden)pollPads(pads,[],emit);
  });
  listen(document,'pointerlockchange',lock);
  listen(document,'pointerlockerror',()=>fault('PointerLock','Browser denied pointer lock'));
  listen(window,'pagehide',()=>emit('Close'));
  const observer=new ResizeObserver(resize);
  observer.observe(canvas);canvas.focus({preventScroll:true});resize();lock();emit('Visible',!document.hidden);
  let padEnabled=true;
  return {
    poll(){if(padEnabled && document.hasFocus() && !document.hidden)try{pollPads(pads,navigator.getGamepads?.()??[],emit);}catch(e){padEnabled=false;pollPads(pads,[],emit);fault('Gamepad',e.message);}},
    close(){abort.abort();observer.disconnect();if(document.pointerLockElement===canvas)document.exitPointerLock();canvas.style.cursor='';},
  };
}
