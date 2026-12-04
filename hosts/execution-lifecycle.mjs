// Explicit offline profiling support. This recorder neither chooses a plan nor
// runs a speculative invocation. Callers measure the execution they requested.
const roles=new Set(['check','compile','setup','convert','transfer','compute','dispatch','output','release','teardown']);
const required=['check','compile','setup','compute','output','teardown'];
const identifier=value=>typeof value==='string'&&/^[A-Za-z0-9:_\-.]{1,128}$/.test(value);
const domain=value=>value==='host'||value==='device';
const bound=2**60;

export function createExecutionRecorder({scope,preparation='cold',clock}={}){
 if(typeof scope!=='string'||scope.length<1||scope.length>4096||!['cold','prepared'].includes(preparation)||typeof clock!=='function')throw Error('execution recorder scope/preparation/clock');
 const resources=Object.create(null),steps=[],samples=[],live=new Set(),used=new Set(),ids=new Set();
 let active=false,failed=false,closed=false;
 const ready=()=>{if(active||failed||closed)throw Error('execution recorder is active, failed or closed');};
 const refs=values=>{
  if(!Array.isArray(values)||values.length>256||values.some(v=>!identifier(v))||new Set(values).size!==values.length)throw Error('execution recorder resource references');
  return [...values];
 };
 const stamp=()=>{const value=clock();if(typeof value!=='bigint'||value<0n)throw Error('execution recorder monotonic nanoseconds');return value;};
 if(preparation==='prepared')for(const role of ['check','compile']){
  ids.add(role);steps.push({id:role,role,domain:'host',phase:role,count:0,uses:[],allocate:[],release:[]});
 }
 const recorder=Object.freeze({
  region(spec,body){
   ready();
   if(spec===null||typeof spec!=='object'||Object.keys(spec).some(k=>!['id','role','domain','uses','allocate','release'].includes(k))||typeof body!=='function')throw Error('execution recorder region');
   const {id,role,domain:owner='host',uses:requestedUses=[],allocate:requestedAllocations={},release:requestedReleases=[]}=spec;
   if(!identifier(id)||id.length>63||ids.has(id)||!roles.has(role)||!domain(owner)||steps.length>=512)throw Error('execution recorder step identity/budget');
   const uses=refs(requestedUses),release=refs(requestedReleases);
   if(requestedAllocations===null||typeof requestedAllocations!=='object'||Array.isArray(requestedAllocations))throw Error('execution recorder allocations');
   const descriptors=Object.entries(requestedAllocations),allocate=refs(descriptors.map(([name])=>name));
   if(Object.keys(resources).length+allocate.length>256||uses.some(name=>!live.has(name))||allocate.some(name=>used.has(name))||release.some(name=>!live.has(name)&&!allocate.includes(name)))throw Error('execution recorder allocation lifetime/budget');
   if(role!=='transfer'&&uses.some(name=>resources[name].domain!==owner)||release.some(name=>(resources[name]??requestedAllocations[name]).domain!==owner))throw Error('execution recorder cross-domain resource use');
   const captured=Object.create(null);
   for(const [name,value]of descriptors){
    if(value===null||typeof value!=='object'||Object.keys(value).length!==2||!Object.hasOwn(value,'bytes')||!Object.hasOwn(value,'domain')||value.domain!==owner||value.bytes!==null&&(!Number.isSafeInteger(value.bytes)||value.bytes<0||value.bytes>bound))throw Error('execution recorder resource descriptor');
    captured[name]={domain:value.domain,bytes:value.bytes};
   }
   // Check everything before executing. A failed measured invocation invalidates
   // the recording; no partial history can become successful timing evidence.
   const start=stamp();active=true;
   const finish=value=>{
    try{
     const end=stamp();if(end<start)throw Error('execution recorder clock moved backwards');
     for(const name of allocate){resources[name]=captured[name];used.add(name);live.add(name);}
     for(const name of release)live.delete(name);
     ids.add(id);steps.push({id,role,domain:owner,phase:id,count:1,uses,allocate,release});
     samples.push({phase:id,ns:String(end-start)});active=false;return value;
    }catch(error){failed=true;active=false;throw error;}
   };
   const fail=error=>{failed=true;active=false;throw error;};
   try{
    const result=body();
    return result&&typeof result.then==='function'?Promise.resolve(result).then(finish,fail):finish(result);
   }catch(error){return fail(error);}
  },
  finish({elapsedNs}={}){
   ready();
   if(live.size||required.some(role=>!steps.some(step=>step.role===role)))throw Error('execution recorder leaked resources or missing boundary');
   if(elapsedNs!==undefined){
    const measured=samples.reduce((total,sample)=>total+BigInt(sample.ns),0n);
    if(typeof elapsedNs!=='bigint'||elapsedNs<measured||steps.length>=512||ids.has('recording-overhead'))throw Error('execution recorder complete elapsed boundary');
    steps.push({id:'recording-overhead',role:'dispatch',domain:'host',phase:'recording-overhead',count:1,uses:[],allocate:[],release:[]});
    samples.push({phase:'recording-overhead',ns:String(elapsedNs-measured)});
   }
   closed=true;
   return structuredClone({schema:1,kind:'ink-execution-recording-v1',scope,preparation,variant:{resources,steps},samples,elapsed_ns:elapsedNs===undefined?null:String(elapsedNs),
    disclosure:'Explicit nonoverlapping measured regions; declared physical resources only. Unknown sizes remain null. Resource charges are not heap/RSS. Scope/measurements do not grant semantic or profitability authority.'});
  },
 });
 return recorder;
}
