// Explicit offline regions and actual logical device allocation lifetimes.
// No scheduling, speculative execution or profitability decision belongs here.
const roles=new Set(['check','compile','setup','convert','transfer','compute','dispatch','output','release','teardown']);
const name=x=>typeof x==='string'&&/^[A-Za-z0-9:_\-.]{1,40}$/.test(x);
export function deviceExecutionClock(){const ns=Math.floor(performance.now()*1e6);if(!Number.isSafeInteger(ns)||ns<0)throw Error('device recording clock');return BigInt(ns);}
export function createDeviceExecutionRecorder({scope,preparation='prepared',clock=deviceExecutionClock}={}){
 if(typeof scope!=='string'||!scope||scope.length>4096||!['cold','prepared'].includes(preparation)||typeof clock!=='function')throw Error('device recording configuration');
 const stamp=()=>{const ns=clock();if(typeof ns!=='bigint'||ns<0n)throw Error('device recording clock');return ns;};
 const start=stamp(),regions=[],ids=new Set();let active=false,failed=false,closed=false,last=start;
 const ready=()=>{if(active||failed||closed)throw Error('device recording active, failed or closed');};
 return Object.freeze({
  async region({id,role,domain='host'},body){
   ready();if(!name(id)||id==='overhead'||ids.has(id)||!roles.has(role)||!['host','device'].includes(domain)||typeof body!=='function'||regions.length>=32)throw Error('device recording region');
   const begin=stamp();if(begin<last)throw Error('device recording clock moved backwards');
   active=true;ids.add(id);
   try{const value=await body();const end=stamp();if(end<begin)throw Error('device recording clock moved backwards');regions.push({id,role,domain,begin,end});last=end;active=false;return value;}
   catch(error){active=false;failed=true;throw error;}
  },
  finish(trace){
   ready();closed=true;const end=stamp();if(end<last)throw Error('device recording clock moved backwards');
   if(!trace||trace.schema!==1||trace.kind!=='ink-device-allocations-v1'||trace.valid!==true||trace.closed!==true||!Array.isArray(trace.events)||trace.events.length>512)throw Error('device recording requires a complete valid allocation trace');
   const ns=value=>{if(typeof value!=='string'||!/^\d{1,30}$/.test(value))throw Error('device allocation timestamp');return BigInt(value);};
   const traceStart=ns(trace.start_ns),traceEnd=ns(trace.end_ns);
   if(traceStart<start||traceEnd>end||traceEnd<traceStart)throw Error('device allocation clock/boundary mismatch');
   const resources=Object.assign(Object.create(null),{'host-private':{domain:'host',bytes:null}}),owners=new Map(),ever=new Set();
   let previous=traceStart;
   const events=trace.events.map(event=>{
    if(!event||Object.keys(event).sort().join(',')!=='bytes,id,kind,ns,owner,region'||!name(event.region)||!name(event.id)||!name(event.owner)||!['allocate','release'].includes(event.kind)||!Number.isSafeInteger(event.bytes)||event.bytes<4||event.bytes>2**60)throw Error('device allocation descriptor');
    const time=ns(event.ns);if(time<previous||time>traceEnd)throw Error('device allocation event order');previous=time;
    if(event.kind==='allocate'){
     if(ever.has(event.id)||Object.hasOwn(resources,event.id)||ever.size>=255)throw Error('device allocation resource budget/identity');
     ever.add(event.id);owners.set(event.id,event.owner);resources[event.id]={domain:'device',bytes:event.bytes};
    }else{
     if(owners.get(event.id)!==event.owner||resources[event.id]?.bytes!==event.bytes)throw Error('device allocation owner/size mismatch');owners.delete(event.id);
    }
    return {...event,time};
   });
   if(owners.size)throw Error('device allocation trace leaks buffers');
   if(['setup','compute','output','teardown',...(preparation==='cold'?['check','compile']:[])].some(role=>!regions.some(region=>region.role===role)))throw Error('device recording missing boundary roles');
   const intervals=[];let cursor=start;
   for(const region of regions){
    intervals.push({id:'overhead',role:'dispatch',domain:'host',begin:cursor,end:region.begin});
    intervals.push(region);cursor=region.end;
   }
   intervals.push({id:'overhead',role:'dispatch',domain:'host',begin:cursor,end});
   const steps=[],samples=[];
   if(preparation==='prepared')for(const role of ['check','compile'])steps.push({id:role,role,domain:'host',phase:role,count:0,uses:[],allocate:[],release:[]});
   const markers=[{time:start,id:'start',role:'dispatch',domain:'host',allocate:['host-private'],release:[]}];let index=0;
   for(const interval of intervals){
    markers.push({time:interval.begin,id:interval.id,role:interval.role,domain:interval.domain,allocate:[],release:[]});
    while(index<events.length&&events[index].region===interval.id){
     const event=events[index++];if(event.time<interval.begin||event.time>interval.end)throw Error('device allocation outside attributed region');
     markers.push({time:event.time,id:interval.id,role:interval.role,domain:'device',allocate:event.kind==='allocate'?[event.id]:[],release:event.kind==='release'?[event.id]:[]});
    }
   }
   if(index!==events.length)throw Error('device allocation coverage');
   markers.push({time:end,id:'end',role:'dispatch',domain:'host',allocate:[],release:['host-private']});
   if(steps.length+markers.length>512)throw Error('device recording step budget');
   for(let i=0;i<markers.length;i++){
    const marker=markers[i],next=markers[i+1]?.time??end,id='e'+i+'-'+marker.id;
    if(next<marker.time)throw Error('device recording time order');
    steps.push({id,role:marker.role,domain:marker.domain,phase:id,count:1,uses:[],allocate:marker.allocate,release:marker.release});samples.push({phase:id,ns:String(next-marker.time)});
   }
   return structuredClone({schema:1,kind:'ink-execution-recording-v1',scope,preparation,variant:{resources,steps},samples,elapsed_ns:String(end-start),
    disclosure:'Explicit once-only host-clock regions split at actual logical WebGPU allocation/destruction events. Every interval/gap is priced. Allocations include scratch/readback and share alias identities; driver reclamation/heap remain unknown. Host private bytes are null; device buffer charges are not RSS. Prepared checking/compilation are excluded explicitly. No live probe or profitability authority.'});
  },
 });
}
