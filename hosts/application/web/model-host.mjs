// The tags mirror std:application. Ink sums use nested Result and named payloads.
import manifest from './manifest.mjs';
import {storageBytes} from './platform.mjs';
const basic = ['Key','Pointer','Button','Wheel','Resize','Focus','Text','Completion','Fault','Close'];
const extended = ['Basic','Visible','PointerLocked','Controller','Axis','PadButton','Asset','Device','AudioEnded'];
const commands = ['Upload','Title','PointerLock','CursorVisible','Quit','Play','Stop','Store','Load','Stream','Prefetch','Release','Volume','Subview'];

function sum(names, type, value) {
  const index = names.indexOf(type);
  if (index < 0) throw new Error('Unknown application event ' + type);
  let payload = type === 'Close' ? {} : {item0:value};
  if (index + 1 < names.length) payload = {Ok:payload};
  for (let i = 0; i < index; ++i) payload = {Err:payload};
  return {payload};
}

export function inputPacket({sequence,dt,events}) {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff ||
      !Number.isFinite(dt) || !Number.isFinite(Math.fround(dt)) || dt < 0 ||
      !Array.isArray(events) || events.length > 4096) throw new RangeError('Invalid application input');
  const packet = [];
  // Bound the aggregate before expanding bytes into decimal JSON. A packet
  // with two full zero-filled saves can fit the JSON byte limit.
  let completionWords = 0;
  for (const {type,value,seconds=0} of events) {
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Invalid event timestamp');
    if (type === 'Completion') {
      completionWords += value?.result?.Ok?.length ?? 0;
      if (completionWords > storageBytes) throw new RangeError('Application input limit for completion data');
    }
    const common = basic.includes(type);
    if (!common && (!extended.includes(type) || type === 'Basic')) throw new Error('Unknown application event ' + type);
    const base = common ? sum(basic,type,value) : null;
    if (manifest.timed) packet.push({seconds,event:sum(extended,common?'Basic':type,common?base:value)});
    else if (common) packet.push(base);
  }
  return {sequence, dt:Math.fround(dt), events:packet};
}

// The ABI represents Wasm integer tokens as BigInt. Only the closed application
// command schema uses u32 exclusively. User event values retain wide integers.
function narrow(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffn) throw new RangeError('Command integer outside u32');
    return Number(value);
  }
  if (Array.isArray(value)) return value.map(narrow);
  if (typeof value === 'object' && value) return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,narrow(v)]));
  return value;
}
export function command({payload},wasm=false) {
  let index=0;
  while (index+1<commands.length && Object.hasOwn(payload,'Err')) {++index;payload=payload.Err;}
  if (index+1<commands.length) payload=payload.Ok;
  const type=commands[index];
  if (type==='Quit') return {type};
  if(type==='Upload'&&manifest.web_transfer==='words')return {type,value:payload.item0};
  if (!payload || !Object.hasOwn(payload,'item0')) throw new Error('Invalid command payload');
  return {type,value:wasm?narrow(payload.item0):payload.item0};
}
function eventId(event) {
  return {commit:String(event.commit),position:String(event.position),channel:event.channel,value:event.value};
}
async function bytes(url) {
  const response=await fetch(url);
  if (!response.ok) throw new Error('Unable to load application model');
  return new Uint8Array(await response.arrayBuffer());
}
async function open(snapshot,read) {
  if (manifest.web_cpu==='javascript') {
    const {createState}=await import('./model.mjs');
    const state=createState();
    if(snapshot) await state.restore(snapshot);
    // Each byte of a Load completion is one u32 node. Allow one full
    // storage record plus the bounded event packet and its sum tags.
    // Keep the generic state API and the depth limit unchanged.
    const invoke=state.bind(manifest.step,{inputLimits:{nodes:storageBytes+4096*32}});
    return {invoke,outbox:()=>state.outbox,
      ack:e=>state.acknowledgeThrough(e.commit,e.position),checkpoint:()=>state.checkpoint(),
      version:()=>state.version,dispose(){}};
  }
  const {StatefulModule,parseExactJSON,stringifyExactJSON}=await import('./state-wasm.mjs');
  const module=await StatefulModule.instantiate(await read(new URL('./model.wasm', import.meta.url)));
  const state=snapshot?module.restore(snapshot):module.create();
  const words=manifest.web_transfer==='words';
  const entry=words?'ink_application_words_v1':'ink_application_json_v1';
  function invoke(input){
    const packet=module.encoder.encode(stringifyExactJSON(input));
    // Four decimal JSON bytes per stored byte, plus the packet envelope.
    if(packet.length>4*storageBytes+1024*1024)throw new RangeError('Application request exceeds 17 MiB');
    const id=module.input(packet);
    let bytes;
    try {bytes=module.take(module.call(entry,state.handle,id)>>>0);}
    finally {module.release(id);}
    if(!words)return parseExactJSON(module.decoder.decode(bytes));
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
    let cursor=4+view.getUint32(0,true);
    if(cursor>bytes.length)throw new Error('Truncated word upload header');
    const reply=parseExactJSON(module.decoder.decode(bytes.subarray(4,cursor)));
    if(reply.schema!==1n||!Array.isArray(reply.uploads)) throw new Error('Unsupported application upload format');
    for(const [slot,name,n] of reply.uploads){
      const length=Number(n),index=Number(slot);
      if(!Number.isSafeInteger(length)||length<0||length*4>bytes.length-cursor||reply.result.commands[index]!==null)
        throw new Error('Invalid word upload boundary');
      const data=new Array(length);
      for(let i=0;i<length;i++,cursor+=4)data[i]=view.getUint32(cursor,true);
      reply.result.commands[index]={payload:{Ok:{item0:{name,words:data}}}};
    }
    if(cursor!==bytes.length)throw new Error('Trailing application words');
    return reply;
  }
  return {invoke,outbox:()=>state.events(),
    ack:e=>state.acknowledge(e.commit,e.position),checkpoint:()=>state.snapshot(),
    version:()=>state.version(),dispose:()=>state.dispose()};
}

/**
 * An application model never runs arbitrary uploaded code. Commands become
 * visible after commit. A rejected event stays queued and blocks further input.
 * Use an idempotent consumer keyed by (commit,position) for durable delivery.
 */
export async function createModel({snapshot,read=bytes,onEvent=()=>{},execute=()=>{},present=()=>{},onFault=()=>{}}={}) {
  const state=await open(snapshot,read);
  let busy=false, closed=false, disposed=false, pending=null;
  async function exclusive(task) {
    if (busy) throw new Error('Concurrent application operation');
    if (disposed) throw new Error('Disposed application');
    busy=true;
    try {return await task();} finally {busy=false;}
  }
  async function deliver() {
    for(const raw of state.outbox()) {
      const event=eventId(raw);
      if (await onEvent(event)===false) throw new Error('Application event delivery declined');
      state.ack(raw);
    }
  }
  async function runPending() {
    await deliver();
    if (!pending) return null;
    const result=pending;
    pending=null;
    for (const action of result.commands) {
      if (action.type==='Quit') {closed=true;break;}
      try {await execute(action);} catch(e) {onFault(action.type,String(e.message??e));}
    }
    if (result.present && !closed) {
      try {await present();} catch(e){onFault('Present',String(e.message??e));}
    }
    return result;
  }
  return Object.freeze({
    get closed(){return closed;},
    get version(){return String(state.version());},
    get waiting(){return pending!==null;},
    async step(input) {
      return exclusive(async()=>{
        if(closed) throw new Error('Application has quit');
        if(pending) throw new Error('Retry the pending application effects first');
        await deliver();
        const reply=state.invoke(inputPacket(input));
        if(!reply.committed) throw new Error('Application step did not commit');
        const actions=[];
        for (const item of reply.result.commands) {
          const action=command(item,manifest.web_cpu==='wasm32');
          actions.push(action);
          if(action.type==='Quit') break;
        }
        pending={version:String(reply.version),events:reply.events.map(eventId),commands:actions,
          present:reply.result.present && actions.at(-1)?.type!=='Quit'};
        return runPending();
      });
    },
    retry:()=>exclusive(runPending),
    checkpoint:()=>exclusive(()=>state.checkpoint()),
    close(){if(busy) throw new Error('Application is busy');if(!disposed){state.dispose();disposed=closed=true;}},
  });
}

export async function replay(inputs,options={}) {
  const model=await createModel(options),frames=[];
  try {
    for (const input of inputs) {
      frames.push(await model.step(input));
      if(model.closed) break;
    }
    return {frames,snapshot:await model.checkpoint()};
  } finally {model.close();}
}
