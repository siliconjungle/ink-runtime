import manifest from './manifest.mjs';
import {drain,seedBuffers} from './queue.mjs';
import {createRenderFrame} from './render.mjs';
import {createGLFrame} from './gl.mjs';
import {sourceWords} from './assets.mjs';

const {width,height}=manifest.render_size;
const extent={width,height,depthOrArrayLayers:1};


async function gpuFrame(canvas,words,adapter,notify) {
  const format=navigator.gpu.getPreferredCanvasFormat();
  const device=await adapter.requestDevice();
  const allocations=[];
  let frame,context,closed=false;
  function close(){
    if (closed)return;
    closed=true;
    frame?.close();context?.unconfigure();
    for (const resource of allocations)resource.destroy();
    device.destroy();
  }
  function own(resource){allocations.push(resource);return resource;}
  device.lost.then(info=>{if(!closed)notify(info.message||info.reason);});
  device.addEventListener('uncapturederror',e=>{e.preventDefault();if(!closed)notify(e.error.message);});
  try {
    device.pushErrorScope('validation');
    frame=await createRenderFrame(device,format,width,height);
    const buffers=Object.create(null);
    for (const [name,data] of Object.entries(words)){
      const usage=GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST|GPUBufferUsage.UNIFORM|GPUBufferUsage.STORAGE;
      buffers[name]=own(device.createBuffer({size:data.byteLength,usage,label:name}));
    }
    await seedBuffers(device.queue,buffers,words,()=>closed);
    const bindings=frame.bind(buffers);
    const output=own(device.createTexture({size:extent,format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC}));
    const view=output.createView();
    const error=await device.popErrorScope();
    if (error)throw new Error(error.message);
    context=canvas.getContext('webgpu');
    if(!context) throw new Error('WebGPU canvas context unavailable');
    context.configure({device,format,alphaMode:'opaque',usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_DST});
    let outstanding=0,pendingWrites=true;
    async function flush() {if(outstanding||pendingWrites){await drain(device.queue,()=>closed);outstanding=0;pendingWrites=false;}}
    return {close,device,flush,
      upload(name,words) {device.queue.writeBuffer(buffers[name],0,words);pendingWrites=true;},
      async draw(){
        if(outstanding>=2)await flush();
        const encoder=device.createCommandEncoder();
        frame.draw(encoder,view,bindings);
        encoder.copyTextureToTexture({texture:output},{texture:context.getCurrentTexture()},extent);
        device.queue.submit([encoder.finish()]);++outstanding;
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
          read.unmap();outstanding=0;pendingWrites=false;
          if(format==='bgra8unorm')for(let i=0;i<out.length;i+=4){const r=out[i+2];out[i+2]=out[i];out[i]=r;}
          return out;
        }finally{read.destroy();}
      },
    };
  } catch(error) {close();throw error;}
}

export async function createDevice(canvas,store,{api='auto',onDevice=()=>{},onFault=()=>{},budgets={}}={}) {
  const allowed=manifest.web_graphics;
  if(!['auto','webgpu','webgl2'].includes(api) || (api!=='auto' && allowed!=='both' && api!==allowed))throw new Error('Graphics API not in application bundle');
  const words=await sourceWords(store);
  const wordsInFlight=new Set();
  const requests=[];
  for(const f of [manifest.frame,manifest.frame.fallback])if(f)
    for(const p of f.passes)requests.push(p.draw);
  canvas.width=width;canvas.height=height;
  let closed=false, lost=false, active, recovering, context, generation=0;
  const auto=api==='auto';
  let adapter;
  if(api!=='webgl2' && allowed!=='webgl2') {
    try{adapter=await navigator.gpu?.requestAdapter();}catch(e){if(!auto||allowed==='webgpu')throw e;}
  }
  if(!adapter&&(api==='webgpu'||allowed==='webgpu'))throw new Error('No WebGPU adapter');
  api=adapter?'webgpu':'webgl2';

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
    if(recreate)recover().catch(e=>onFault('Device',e.message));
  }
  async function initialize(){
    if(closed)throw new Error('Closed renderer');
    const token=++generation;
    const onLoss=message=>{if(token===generation)invalidate(message,true);};
    let ready;
    if(api==='webgpu'){
      const selected=adapter??await navigator.gpu?.requestAdapter();
      if(!selected)throw new Error('WebGPU adapter unavailable during recovery');
      adapter=null;
      ready=await gpuFrame(canvas,words,selected,onLoss);
    }else{
      if(context.isContextLost())throw new Error('WebGL2 context is still lost');
      ready=createGLFrame(context,width,height,words,budgets);
    }
    if(closed||generation!==token){ready.close();throw new Error('Stale graphics initialization');}
    active=ready;wordsInFlight.clear();
    if(lost){lost=false;onDevice(true,'restored');}
  }
  function recover(){
    if(closed)return Promise.reject(new Error('Closed renderer'));
    if(active&&!lost)return Promise.resolve();
    if(!recovering)recovering=initialize().finally(()=>{recovering=null;});
    return recovering;
  }
  function close(){
    closed=true;generation++;
    abort.abort();active?.close();active=null;
    for(const name of Object.keys(words))delete words[name];
  }
  try{await recover();}catch(e){close();throw e;}
  return Object.freeze({
    get api(){return api;},
    get available(){return !closed&&!lost;},
    get hardware(){return active?.device??context;},
    recover,close,
    upload({name,words:values}) {
      if(closed)throw new Error('Closed renderer');
      const array=words[name];
      if(!array || values.length>array.length)throw new Error('Upload outside declared buffer '+name);
      array.set(values);
      wordsInFlight.add(name);
    },
    async flush(present=false) {
      if(closed)throw new Error('Closed renderer');
      if(!active)return false;
      const target=active;
      for(const name of wordsInFlight)target.upload(name,words[name]);
      wordsInFlight.clear();
      if(present) {
        for(const draw of requests){
          const count=draw.packed_count===null?draw.instances:words[draw.packed_count][0];
          if(draw.vertices*count>67108864)throw new Error('Application draw exceeds vertex budget');
        }
        await target.draw();
      } else await target.flush?.();
      return target===active;
    },
    async pixels(){if(!active)throw new Error('Renderer unavailable');return active.pixels();},
  });
}
