// Verified 64 KiB chunks. Explicitly retained render words are separate from
// this evictable byte cache so a device can be reconstructed after loss.
import manifest from './manifest.mjs';
const CHUNK=65536;
export async function digest(bytes) {
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(result), x=>x.toString(16).padStart(2,'0')).join('');
}
async function bounded(response,limit) {
  if (!response.ok || !response.body) throw new Error('Unable to read application asset');
  const out=new Uint8Array(limit);
  const reader=response.body.getReader();
  let n=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if(done) break;
      if(value.length>limit-n) throw new Error('Oversized asset');
      out.set(value,n);n+=value.length;
    }
  } finally {await reader.cancel();}
  if(n!==limit) throw new Error('Truncated asset');
  return out;
}
export class AssetStore {
  #files=new Map(); #cache=new Map(); #inflight=new Map(); #used=0; #limit; #load;
  #closed=false; #abort=new AbortController(); #epoch=new Map();
  constructor({files=manifest.assets,limit=128*1024*1024,load=(...args)=>fetch(...args)}={}) {
    if(!Number.isSafeInteger(limit)||limit<CHUNK) throw new Error('Invalid asset cache limit');
    this.#limit=limit;this.#load=load;
    for(const file of files)this.#files.set(file.name,file);
  }
  info(name,kind) {
    if(this.#closed) throw new Error('Closed asset store');
    const file=this.#files.get(name);
    if(!file || (kind && file.kind!==kind)) throw new Error('Unknown application asset '+name);
    return file;
  }
  get retainedBytes(){return this.#used;}
  #retain(name,bytes,epoch) {
    if(this.#closed || this.#epoch.get(name)!==epoch || bytes.length>this.#limit)return;
    const prior=this.#cache.get(name);
    if(prior){this.#cache.delete(name);this.#used-=prior.length;}
    while(this.#used+bytes.length>this.#limit){
      const oldest=this.#cache.keys().next().value;
      this.#used-=this.#cache.get(oldest).length;this.#cache.delete(oldest);
    }
    this.#cache.set(name,bytes);this.#used+=bytes.length;
  }
  async #range(file,first,end,all=false) {
    const epoch=this.#epoch.get(file.name);
    const from=Math.floor(first/CHUNK)*CHUNK,to=Math.min(file.size,Math.ceil(end/CHUNK)*CHUNK);
    const url=new URL('assets/'+file.sha256,import.meta.url);
    const headers=all?{}:{Range:'bytes='+from+'-'+(to-1)};
    const response=await this.#load(url,{headers,signal:this.#abort.signal,redirect:'error'});
    let bytes;
    if(response.status===206 && !all){
      if(response.headers.get('Content-Range')!=='bytes '+from+'-'+(to-1)+'/'+file.size) throw new Error('Invalid asset range');
      bytes=await bounded(response,to-from);
      for(let n=0;n<bytes.length;n+=CHUNK) {
        if(await digest(bytes.subarray(n,n+CHUNK))!==file.chunks[(from+n)/CHUNK]) throw new Error('Damaged asset chunk');
      }
      return bytes.slice(first-from,end-from);
    }
    if(response.status!==200)throw new Error('Invalid asset response');
    bytes=await bounded(response,file.size);
    if(await digest(bytes)!==file.sha256)throw new Error('Damaged asset');
    this.#retain(file.name,bytes,epoch);
    return all?bytes:bytes.slice(first,end);
  }
  async acquire(name,kind) {
    const file=this.info(name,kind);
    let bytes=this.#cache.get(name);
    if(bytes) {this.#cache.delete(name);this.#cache.set(name,bytes);return bytes;}
    if(!this.#inflight.has(name)) {
      const task=this.#range(file,0,file.size,true);
      this.#inflight.set(name,task);
      const clear=()=>{if(this.#inflight.get(name)===task)this.#inflight.delete(name);};
      task.then(clear,clear);
    }
    return this.#inflight.get(name);
  }
  async stream(name,offset,length) {
    const file=this.info(name);
    if(!Number.isInteger(offset)||offset<0||!Number.isInteger(length)||length<1||length>262144||offset>file.size-length)
      throw new Error('Invalid asset range');
    const cached=this.#cache.get(name);
    return cached?cached.slice(offset,offset+length):this.#range(file,offset,offset+length);
  }
  release(name) {
    this.info(name);
    this.#epoch.set(name,(this.#epoch.get(name)??0)+1);
    this.#inflight.delete(name);
    const entry=this.#cache.get(name);
    if(entry){this.#cache.delete(name);this.#used-=entry.length;}
  }
  close(){this.#closed=true;this.#abort.abort();this.#inflight.clear();this.#cache.clear();this.#used=0;}
}

export async function sourceWords(store) {
  const words=Object.create(null);
  const used=new Set();
  for(const frame of [manifest.frame,manifest.frame.fallback]) if(frame)
    for(const pass of frame.passes) for(const item of pass.bindings)if(item.resource!=='FloatTexture')used.add(item.source);
  for(const name of used) {
    const bytes=await store.acquire(name,'buffer');
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
    const data=new Uint32Array(bytes.length/4);
    for(let i=0;i<data.length;i++)data[i]=view.getUint32(i*4,true);
    words[name]=data;store.release(name);
  }
  return words;
}
