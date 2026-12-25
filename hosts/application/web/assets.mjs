// Verified 64 KiB chunks. Explicitly retained render words are separate from
// this evictable byte cache so a device can be reconstructed after loss.
import manifest from './manifest.mjs';
const CHUNK=65536;
const renderWords=Symbol('render words');
const littleEndian=new Uint8Array(new Uint32Array([1]).buffer)[0]===1;
function decodeWords(bytes,exclusive=false) {
  if(bytes.byteLength%4!==0)throw new Error('Unaligned application buffer');
  if(littleEndian && bytes.byteOffset%4===0){
    const words=new Uint32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);
    return exclusive?words:words.slice();
  }
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const words=new Uint32Array(bytes.byteLength/4);
  for(let i=0;i<words.length;i++)words[i]=view.getUint32(i*4,true);
  return words;
}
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
  acquire(name,kind) {return this.#read(name,kind,false);}
  [renderWords](name) {return this.#read(name,'buffer',true);}
  async #read(name,kind,render) {
    const file=this.info(name,kind);
    const epoch=this.#epoch.get(name);
    let job=this.#inflight.get(name);
    // A reader can arrive after #range retained the bytes, but before
    // the original waiter resumes. Mark it even on a cache hit.
    if(job)job.shared=true;
    let bytes=this.#cache.get(name);
    if(bytes) {
      this.#cache.delete(name);
      this.#cache.set(name,bytes);
    } else {
      if(!job){
        job={task:this.#range(file,0,file.size,true),shared:false};
        this.#inflight.set(name,job);
      }
      try{bytes=await job.task;}
      finally{if(this.#inflight.get(name)===job)this.#inflight.delete(name);}
    }
    if(!render)return bytes;
    // bounded() allocated a private, exact-sized buffer. Adopt it only
    // after verification and eviction, before another caller can see it.
    // Cached or concurrently acquired data may still have a writer.
    const current=this.#epoch.get(name)===epoch;
    if(current)this.release(name);
    return decodeWords(bytes,current && !!job && !job.shared);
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
    for(const pass of frame.passes) for(const item of pass.bindings){
      if(item.resource!=='FloatTexture' && item.resource!=='UintTexture')used.add(item.source);
    }
  for(const name of used) {
    if(Object.getPrototypeOf(store)===AssetStore.prototype && store.acquire===AssetStore.prototype.acquire &&
       store.release===AssetStore.prototype.release) {
      words[name]=await store[renderWords](name);
    } else {
      // Injected asset providers retain ownership of their views.
      words[name]=decodeWords(await store.acquire(name,'buffer'));
      store.release(name);
    }
  }
  return words;
}
