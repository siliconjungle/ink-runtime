import manifest from './manifest.mjs';
import {PresentationTimeout,drain,seedBuffers,submissionWindow} from './queue.mjs';
import * as render from './render.mjs';
import {sourceWords} from './assets.mjs';

const {width,height}=manifest.render_size;
// Same envelope as application configuration. Exact WASM integers arrive as BigInt.
function dimension(n){
  if(typeof n==='bigint')n=Number(n);
  if(!Number.isInteger(n)||n<1||n>16384)throw new RangeError('Invalid render dimension');
  return n;
}
function physical(regions,size){
  if(!regions||size===manifest.render_size)return regions;
  const x=i=>Math.round(i*size.width/width),y=i=>Math.round(i*size.height/height);
  return regions.map(r=>({x:x(r.x),y:y(r.y),width:x(r.x+r.width)-x(r.x),height:y(r.y+r.height)-y(r.y)}))
    .filter(r=>r.width&&r.height);
}

// Match the native host. Regions are expressed in the application's
// render resolution, independently of the CSS or swap-chain size.
export function checkedRegions(regions) {
  if (!Array.isArray(regions)||!regions.length||regions.length>16)
    throw new RangeError('Subview requires 1 to 16 regions');
  return regions.map(({x,y,width:w,height:h})=>{
    if(![x,y,w,h].every(Number.isSafeInteger)||x<0||y<0||w<=0||h<=0||x+w>width||y+h>height)
      throw new RangeError('Subview outside render surface');
    return {x,y,width:w,height:h};
  });
}


class Interrupted extends Error {}
// Device negotiation has no canvas ownership. A late device must not
// survive a timeout, even when the host has already selected WebGL.
async function negotiate(pending,timeout,dispose){
  if(!timeout)return pending;
  let timer,expired=false;
  try{
    return await Promise.race([
      Promise.resolve(pending).then(value=>{if(expired)dispose?.(value);return value;}),
      new Promise((_,reject)=>{timer=setTimeout(()=>{
        expired=true;reject(new PresentationTimeout('WebGPU negotiation timed out'));
      },timeout);}),
    ]);
  }finally{clearTimeout(timer);}
}
async function requestGPU(size,timeout,allowGL){
  let adapter;
  try{adapter=await negotiate(navigator.gpu?.requestAdapter(),timeout);}
  catch(error){if(allowGL)return null;throw error;}
  if(!adapter){
    if(allowGL)return null;
    throw new Error('No WebGPU adapter');
  }
  let request;
  try{request=render.renderDeviceOptions?.(adapter.limits,size.width,size.height)??{};}
  catch(error){
    // Only the emitted renderer's two capability diagnostics qualify.
    if(allowGL&&(error.message==='Render frame textures exceed device limits'||
       /^Render pass .+ (vertex|fragment) requires [0-9]+ storage buffers, maxStorageBuffersPerShaderStage is [0-9]+$/.test(error.message)))return null;
    throw error;
  }
  const format=navigator.gpu.getPreferredCanvasFormat();
  try{
    const device=await negotiate(adapter.requestDevice(request),timeout,late=>late.destroy());
    return {device,format};
  }catch(error){
    if(allowGL&&(error instanceof PresentationTimeout||error.name==='OperationError'||error.name==='NotSupportedError'))return null;
    throw error;
  }
}
async function gpuFrame(canvas,words,{device,format},notify,wordsInFlight,timeout,onFault,{width,height}) {
  let extent={width,height,depthOrArrayLayers:1};
  const allocations=[];
  const stop=new AbortController();
  const watch={signal:stop.signal,timeout};
  let fatal;
  let frame,output,composite,context,closed=false;
  function close(){
    if (closed)return;
    closed=true;
    stop.abort(new Interrupted('Graphics device closed'));
    frame?.close();output?.destroy();composite?.destroy();context?.unconfigure();
    for (const resource of allocations)resource.destroy();
    device.destroy();
  }
  function own(resource){allocations.push(resource);return resource;}
  device.lost.then(info=>{
    if(closed||fatal)return;
    const message=info.message||info.reason;
    stop.abort(new Interrupted(message));
    notify(message);
  });
  device.addEventListener('uncapturederror',e=>{
    if(closed)return;
    e.preventDefault();
    fatal=new Error(e.error.message);
    stop.abort(fatal);
    onFault('Device',fatal.message);
  });
  try {
    device.pushErrorScope('validation');
    frame=await render.createRenderFrame(device,format,width,height);
    const buffers=Object.create(null);
    const indices=new Set();
    for(const candidate of [manifest.frame,manifest.frame.fallback])if(candidate)
      for(const pass of candidate.passes)if(pass.draw.index16!=null)indices.add(pass.draw.index16);
    for (const [name,data] of Object.entries(words)){
      const usage=GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST|GPUBufferUsage.UNIFORM|GPUBufferUsage.STORAGE|
        (indices.has(name)?GPUBufferUsage.INDEX:0);
      buffers[name]=own(device.createBuffer({size:data.byteLength,usage,label:name}));
    }
    // The initial copies cover all earlier edits. Seeding can yield between
    // chunks, so writes during recovery must still reach the next flush.
    wordsInFlight.clear();
    await seedBuffers(device.queue,buffers,words,()=>closed,undefined,watch);
    let bindings=frame.bind(buffers,words,true);
    const copies=GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC;
    const target=size=>device.createTexture({size,format,usage:GPUTextureUsage.RENDER_ATTACHMENT|copies});
    output=target(extent);
    let view=output.createView();
    const error=await device.popErrorScope();
    if (error)throw new Error(error.message);
    stop.signal.throwIfAborted();
    context=canvas.getContext('webgpu');
    if(!context) throw new Error('WebGPU canvas context unavailable');
    context.configure({device,format,alphaMode:'opaque',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_DST});
    const pending=submissionWindow(device.queue,()=>closed,watch);
    let pendingWrites=true,first=true;
    async function flush() {
      if(fatal)throw fatal;
      if(pending.busy||pendingWrites){
        await drain(device.queue,()=>closed,watch);
        pending.reset();
        pendingWrites=false;
      }
    }
    return {close,device,flush,
      async resize(size){
        await flush();
        if(closed)throw new Error('Closed renderer');
        // Keep the device, uploaded buffers and query objects. Stage new
        // attachments before releasing the last working frame.
        const next={...size,depthOrArrayLayers:1};
        let graph,image,bound,destination;
        device.pushErrorScope('validation');
        device.pushErrorScope('out-of-memory');
        try{
          try{
            graph=await render.createRenderFrame(device,format,size.width,size.height);
            bound=graph.bind(buffers,words,true);
            image=target(next);
            destination=image.createView();
          }finally{
            const [oom,invalid]=await Promise.all([device.popErrorScope(),device.popErrorScope()]);
            if(oom||invalid)throw new Error((oom??invalid).message);
          }
          if(closed)throw new Error('Closed renderer');
        }catch(e){graph?.close();image?.destroy();throw e;}
        frame.close();output.destroy();composite?.destroy();composite=null;
        frame=graph;bindings=bound;output=image;view=destination;
        extent=next;width=size.width;height=size.height;
      },
      upload(name,words) {
        device.queue.writeBuffer(buffers[name],0,words);
        if(words.byteLength)bindings.invalidate?.(name);
        pendingWrites=true;
      },
      async draw(regions=null,last=true){
        if(pending.full)await pending.acquire();
        stop.signal.throwIfAborted();
        const encoder=device.createCommandEncoder();
        const commit=frame.draw(encoder,view,bindings);
        if(regions||!last){
          composite??=device.createTexture({size:extent,format,usage:copies});
          if(!regions)encoder.copyTextureToTexture({texture:output},{texture:composite},extent);
          else for(const {x,y,width,height} of regions){
            const origin={x,y};
            encoder.copyTextureToTexture({texture:output,origin},{texture:composite,origin},{width,height});
          }
          if(last)encoder.copyTextureToTexture({texture:composite},{texture:output},extent);
        }
        if(last)encoder.copyTextureToTexture({texture:output},{texture:context.getCurrentTexture()},extent);
        device.queue.submit([encoder.finish()]);
        commit?.();
        pending.submitted();
        if(last&&first&&timeout){
          await flush();
          first=false;
        }
      },
      async pixels(){
        const pitch=Math.ceil(width*4/256)*256;
        const read=device.createBuffer({size:pitch*height,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        try{
          const encoder=device.createCommandEncoder();
          encoder.copyTextureToBuffer({texture:output},{buffer:read,bytesPerRow:pitch},extent);
          device.queue.submit([encoder.finish()]);
          await read.mapAsync(GPUMapMode.READ);
          const src=new Uint8Array(read.getMappedRange()),out=new Uint8Array(width*height*4);
          for(let y=0;y<height;y++)out.set(src.subarray(y*pitch,y*pitch+width*4),y*width*4);
          read.unmap();pending.reset();pendingWrites=false;
          if(format==='bgra8unorm')for(let i=0;i<out.length;i+=4){const r=out[i+2];out[i+2]=out[i];out[i]=r;}
          return out;
        }finally{read.destroy();}
      },
    };
  } catch(error) {close();throw error;}
}

// Compare the words Uint32Array.set would store, including signed inputs.
// Reject changes near the middle or end of a large stream cheaply. Only a
// complete comparison can elide a write: command storage may be reused.
function samePrefix(array,values,length) {
  if(length>=64 && (array[length-1]!== (values[length-1]>>>0) ||
                    array[length>>>1]!== (values[length>>>1]>>>0)))return false;
  for(let i=0;i<length;i++)if(array[i]!== (values[i]>>>0))return false;
  return true;
}

export async function createDevice(canvas,store,{api='auto',onDevice=()=>{},onFault=()=>{},onBuffersReady,budgets={},presentationTimeoutMs=0}={}) {
  if(!Number.isSafeInteger(presentationTimeoutMs)||presentationTimeoutMs<0||presentationTimeoutMs>2147483647)
    throw new RangeError('Invalid presentation timeout');
  const allowed=manifest.web_graphics;
  if(!['auto','webgpu','webgl2'].includes(api) || (api!=='auto' && allowed!=='both' && api!==allowed))throw new Error('Graphics API not in application bundle');
  const words=await sourceWords(store);
  onBuffersReady?.();
  // A command writes a prefix. Retain the longest dirty range when a
  // shorter command follows, plus the entire CPU copy for device recovery.
  const wordsInFlight=new Map();
  function dirty(name,length){
    if(length>(wordsInFlight.get(name)??0))wordsInFlight.set(name,length);
  }
  function writePrefix(name,array,values){
    const length=values.length;
    if(Array.isArray(values)){
      // Read array elements once, even for accessors and coercible values.
      // After the first difference only a copy of the suffix is needed.
      for(let i=0;i<length;i++){
        const word=values[i]>>>0;
        if(array[i]===word)continue;
        dirty(name,length);
        array[i]=word;
        for(i++;i<length;i++)array[i]=values[i];
        break;
      }
      return;
    }
    // Keep native overlapping-copy semantics. Shared memory can change
    // during comparison, so also leave it on the unconditional set path.
    if(length && ArrayBuffer.isView(values) && values.buffer instanceof ArrayBuffer &&
       values.buffer!==array.buffer && samePrefix(array,values,length))return;
    array.set(values);
    dirty(name,length);
  }
  const views=[];
  let viewWords=0;
  const requests=[];
  for(const f of [manifest.frame,manifest.frame.fallback])if(f)
    for(const p of f.passes)requests.push(p.draw);
  let resolution=manifest.render_size,requested=null;
  canvas.width=width;canvas.height=height;
  let closed=false, lost=false, submitting=false, active, recovering, context, generation=0;
  if(!['both','webgpu','webgl2'].includes(allowed))throw new Error('Invalid graphics bundle');
  let initial=api==='webgl2'||allowed==='webgl2'?null:
    await requestGPU(resolution,presentationTimeoutMs,api==='auto'&&allowed==='both');
  api=initial?'webgpu':'webgl2';
  let stalled=null;

  // A combined bundle can carry hundreds of translated stages. Keep the
  // GLSL module graph out of WebGPU startup and reuse it on GL recovery.
  const createGLFrame=api==='webgl2'?(await import('./gl.mjs')).createGLFrame:null;
  const abort=new AbortController();
  if(api==='webgl2') {
    context=canvas.getContext('webgl2',{antialias:false,alpha:false,depth:false,stencil:false,preserveDrawingBuffer:true});
    if(!context)throw new Error('WebGL2 canvas unavailable');
    canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();invalidate('context lost',false);},{signal:abort.signal});
    canvas.addEventListener('webglcontextrestored',()=>{recover().catch(e=>onFault('Device',e.message));},{signal:abort.signal});
  }
  function invalidate(message,recreate) {
    if (closed||lost)return;
    lost=true;generation++;
    active?.close();active=null;
    onDevice(false,message);
    if(recreate&&!submitting)recover().catch(e=>onFault('Device',e.message));
  }
  async function initialize(){
    if(closed)throw new Error('Closed renderer');
    const token=++generation;
    const onLoss=message=>{if(token===generation)invalidate(message,true);};
    let ready;
    if(api==='webgpu'){
      const selected=initial??await requestGPU(resolution,presentationTimeoutMs,false);
      initial=null;
      if(closed||generation!==token){selected.device.destroy();throw new Error('Stale graphics initialization');}
      ready=await gpuFrame(canvas,words,selected,onLoss,wordsInFlight,presentationTimeoutMs,onFault,resolution);
    }else{
      if(context.isContextLost())throw new Error('WebGL2 context is still lost');
      ready=createGLFrame(context,resolution.width,resolution.height,words,budgets);
      wordsInFlight.clear();
    }
    if(closed||generation!==token){ready.close();throw new Error('Stale graphics initialization');}
    active=ready;
    if(lost){lost=false;onDevice(true,'restored');}
  }
  function recover(){
    if(closed)return Promise.reject(new Error('Closed renderer'));
    if(active&&!lost)return Promise.resolve();
    if(!recovering)recovering=initialize().finally(()=>{recovering=null;});
    return recovering;
  }
  function close(){
    closed=true;generation++;stalled=null;
    abort.abort();active?.close();active=null;
    views.length=0;viewWords=0;
    for(const name of Object.keys(words))delete words[name];
  }
  async function submit(target,layers,present){
    // The first draw supplies the full background. The same graph and
    // immutable GPU buffers serve every later draw, in command order.
    const n=layers?.length??0;
    for(let i=0;i<=n;i++){
      const layer=i===0?null:layers[i-1];
      // A view may restore the base values after an intervening view.
      if(layer)for(const [name,data] of layer.uploads)writePrefix(name,words[name],data);
      if(!target||target!==active)continue;
      for(const [name,length] of wordsInFlight){
        const data=words[name];
        // The packed WebGL texture path requires a complete allocation.
        target.upload(name,api==='webgpu'&&length<data.length?data.subarray(0,length):data);
      }
      wordsInFlight.clear();
      if(present) {
        for(const draw of requests){
          if(draw.index16!=null){
            // The standalone WebGPU renderer validates the selected packet
            // immediately before encoding. WebGL shares the same bounds.
            if(api==='webgl2')render.validateIndexed16(words[draw.packed_count],words[draw.index16].length);
            continue;
          }
          const count=draw.packed_count===null?draw.instances:words[draw.packed_count][0];
          if(draw.vertices*count>67108864)throw new Error('Application draw exceeds vertex budget');
        }
        await target.draw(physical(layer?.regions??null,resolution),i===n);
      }
    }
    if(!target)return false;
    if(target!==active&&api==='webgpu'&&presentationTimeoutMs)
      throw new Interrupted('Renderer replaced during presentation');
    if(target!==active)return false;
    if(!present)await target.flush?.();
    return target===active;
  }
  try{await recover();}catch(e){close();throw e;}
  return Object.freeze({
    get api(){return api;},
    get available(){return !closed&&!lost;},
    get hardware(){return active?.device??context;},
    recover,close,
    get stalled(){return stalled!==null;},
    async redraw(){
      if(!stalled||closed)throw new Error('No stalled presentation');
      const {layers}=stalled;
      stalled=null;
      submitting=true;
      try{
        await recover();
        return await submit(active,layers,true);
      }catch(error){
        if(error instanceof PresentationTimeout)invalidate(error.message,false);
        throw error;
      }finally{submitting=false;}
    },
    get resolution(){return {...resolution};},
    requestResolution(value){
      const w=dimension(value.width),h=dimension(value.height);
      const side=Math.min(budgets.maxTextureDimension2D??Infinity,active?.device?.limits?.maxTextureDimension2D??Infinity);
      if(w*h>33554432||Math.max(w,h)>side)
        throw new RangeError('Render resolution exceeds budget');
      requested={width:w,height:h};
    },
    subview(regions) {
      if(closed)throw new Error('Closed renderer');
      if(views.length>=7)throw new RangeError('Too many application subviews');
      views.push({regions:checkedRegions(regions),uploads:new Map()});
    },
    upload({name,words:values}) {
      if(closed)throw new Error('Closed renderer');
      const array=words[name];
      if(!array || values.length>array.length)throw new Error('Upload outside declared buffer '+name);
      if(views.length){
        if(viewWords+values.length>16777216)throw new RangeError('Subview upload budget exceeded');
        // Snapshot borrowed command storage. A later short prefix overwrites
        // only its own words, leaving the previous tail in this view intact.
        const uploads=views[views.length-1].uploads;
        const previous=uploads.get(name);
        if(previous&&values.length<=previous.length)previous.set(values);
        else uploads.set(name,Uint32Array.from(values));
        viewWords+=values.length;
      }else writePrefix(name,array,values);
    },
    async flush(present=false) {
      if(closed)throw new Error('Closed renderer');
      if(stalled)throw new Error('Presentation suspended');
      const resizing=active;
      if(present&&resizing&&requested){
        const size=requested;
        requested=null;
        if(size.width!==resolution.width||size.height!==resolution.height){
          try{
            await resizing.resize(size);
            if(resizing===active){
              resolution=size;
              // Only the backing store changes. CSS and input stay logical.
              canvas.width=size.width;canvas.height=size.height;
            }
          }catch(e){
            if(resizing!==active&&!closed)requested??=size;
            else if(!closed)onFault('Resolution',e.message??e);
          }
        }
      }
      const layers=views.length?views.splice(0):null;
      viewWords=0;
      if(api!=='webgpu'||!presentationTimeoutMs){
        try{return await submit(active,layers,present);}
        catch(error){
          // A loss while waiting for an old fence is a skipped frame.
          // Eager recovery is already running for the default host.
          if(error instanceof Interrupted&&!closed)return false;
          throw error;
        }
      }
      // Retain only words that the subviews can overwrite. Recovery may
      // already have seeded from a later layer, so restore via dirty writes.
      const base=layers&&new Map();
      if(layers)for(const layer of layers)for(const [name,data] of layer.uploads){
        if((base.get(name)?.length??0)<data.length)base.set(name,words[name].slice(0,data.length));
      }
      if(recovering)await recovering;
      const target=active;
      // A loss outside a draw recovers eagerly. During this transaction
      // the caller owns the only retry, including a loss on the replacement.
      submitting=true;
      try{return await submit(target,layers,present);}
      catch(error){
        if(closed||!(error instanceof Interrupted||error instanceof PresentationTimeout))throw error;
        if(target===active)invalidate(error.message,false);
        if(base)for(const [name,data] of base)writePrefix(name,words[name],data);
        // Only the GPU work repeats. Never retry the committed model step,
        // input, storage writes, audio, or application events.
        try{await recover();return await submit(active,layers,present);}
        catch(retry){
          // Keep the original background and ordered split views for a
          // single user-requested redraw. A validation error is final.
          if(!closed&&present&&(retry instanceof PresentationTimeout||retry instanceof Interrupted)){
            if(base)for(const [name,data] of base)writePrefix(name,words[name],data);
            stalled={layers};
          }
          if(retry instanceof PresentationTimeout)invalidate(retry.message,false);
          throw retry;
        }
      }finally{submitting=false;}
    },
    async pixels(){if(!active)throw new Error('Renderer unavailable');return active.pixels();},
  });
}
