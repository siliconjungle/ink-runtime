// WebGL2 adapter for the checked frame and Naga GLSL ES 3.00 bindings.
// Logical row 0 is stored in GL row 0. Flip only the copy to the visible canvas.
import bundle from './stages.mjs';
import manifest from './manifest.mjs';
const rgba=w=>[24,16,8,0].map(s=>((w>>>s)&255)/255);
// A shader that opts into the portable format can encode normalized data
// on devices without half-float render attachments. Strict float targets
// must still fail rather than silently clipping signed or HDR values.
export function attachmentFormat(gl,format) {
  if (format==='Rgba8Unorm') return gl.RGBA8;
  if (format==='R32Uint') return gl.R32UI;
  if (format!=='Rgba16Float' && format!=='Rgba16FloatOr8Unorm')
    throw new Error('Unknown render target format '+format);
  if (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))
    return gl.RGBA16F;
  if (format==='Rgba16FloatOr8Unorm') return gl.RGBA8;
  throw new Error('Floating point render targets unavailable');
}

// WebGL2 has no core base-vertex draw. Specialize only the compiler's Naga
// vertex stage, leaving the original source available to ordinary passes.
function indexedVertex(vertex,fragment) {
  const source=vertex.source;
  if(!/\bgl_VertexID\b/.test(source))return {source,base:null};
  const header='precision highp int;';
  if(vertex.stage!=='Vertex'||!source.includes(header))throw new Error('Unexpected indexed vertex stage');
  let base='inkBaseVertex';
  while(source.includes(base)||fragment.source.includes(base))base+='X';
  return {base,source:source.replace(header,header+'\nuniform highp int '+base+';')
    .replace(/\bgl_VertexID\b/g,'(gl_VertexID + '+base+')')};
}

// Fixed-index restart reserves 65535 for UNSIGNED_SHORT. Widen on upload,
// using bounded scratch even when many passes share a large index bank.
function elementBank(gl,buffer,data) {
  const target=gl.ELEMENT_ARRAY_BUFFER;
  gl.bindBuffer(target,buffer);
  gl.bufferData(target,data.byteLength*2,gl.DYNAMIC_DRAW);
  const scratch=new Uint32Array(Math.min(65536,data.length)*2);
  function update(packet){
    if(packet.length>data.length)throw new Error('Index upload exceeds allocation');
    gl.bindBuffer(target,buffer);
    for(let i=0;i<packet.length;){
      const count=Math.min(scratch.length/2,packet.length-i);
      for(let j=0;j<count;j++){
        const word=packet[i+j];
        scratch[j*2]=word&65535;
        scratch[j*2+1]=word>>>16;
      }
      gl.bufferSubData(target,i*8,scratch,0,count*2);
      i+=count;
    }
  }
  update(data);
  return {buffer,update};
}

function drawIndexed(gl,bank,packet,base) {
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,bank.buffer);
  // device.mjs validates the five-word rows before dispatch.
  for(let i=0,row=1;i<packet[0];i++,row+=5){
    const count=packet[row],instances=packet[row+1];
    if(!count||!instances)continue;
    if(base!==null)gl.uniform1i(base,packet[row+3]);
    gl.drawElementsInstanced(gl.TRIANGLES,count,gl.UNSIGNED_INT,packet[row+2]*4,instances);
  }
}

// Texel zero is the logical word count. Initialize it and the unused tail
// just once per allocation, including on recovery. The retained device words
// are already contiguous, so transfer the first row, body and tail directly.
// WebGL2's typed-array srcOffset counts elements relative to the view.
function wordUploader(gl,texture,length,width,boundary) {
  const first=width-1;
  const rows=Math.floor((length-first)/width);
  const end=first+rows*width,tail=length-end;
  // Keep each large upload within an 8 MiB transfer window.
  const stripe=Math.max(1,Math.floor(2097152/width));
  boundary[0]=length;
  gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,1,1,gl.RED_INTEGER,gl.UNSIGNED_INT,boundary);
  if(tail)gl.texSubImage2D(gl.TEXTURE_2D,0,tail,rows+1,width-tail,1,gl.RED_INTEGER,gl.UNSIGNED_INT,boundary,1);
  return words=>{
    if(words.length!==length)throw new Error('Storage allocation size changed');
    gl.bindTexture(gl.TEXTURE_2D,texture);
    if(first)gl.texSubImage2D(gl.TEXTURE_2D,0,1,0,first,1,gl.RED_INTEGER,gl.UNSIGNED_INT,words);
    for(let i=0;i<rows;i+=stripe){
      gl.texSubImage2D(gl.TEXTURE_2D,0,0,i+1,width,Math.min(stripe,rows-i),
        gl.RED_INTEGER,gl.UNSIGNED_INT,words,first+i*width);
    }
    if(tail)gl.texSubImage2D(gl.TEXTURE_2D,0,0,rows+1,tail,1,gl.RED_INTEGER,gl.UNSIGNED_INT,words,end);
  };
}

export function createGLFrame(gl,width,height,words,budgets={}) {
  const limit=Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE),budgets.maxTextureDimension2D??Infinity);
  const frames=[manifest.frame,manifest.frame.fallback];
  const extent=t=>t.size
    ? {w:t.size.width,h:t.size.height,kind:'fixed'}
    : {w:width*t.scale,h:height*(t.height_scale??t.scale),kind:'relative'};
  const frame=frames.find(f=>f && f.textures.every(t=>{
    const {w,h}=extent(t);
    return w<=limit && h<=limit;
  }));
  if (!frame || width>limit || height>limit) throw new Error('WebGL2 render target limit');
  const free=[];
  let targets=[];
  function release(list){for(const drop of list.reverse())drop();}
  let closed=false;
  function own(create,destroy,list=free) {
    const value=create();
    if (!value) throw new Error('WebGL2 resource allocation failed');
    list.push(()=>destroy(value));return value;
  }
  function close(){if(!closed){closed=true;release(targets);release(free);}}
  function check() {
    if(closed||gl.isContextLost())throw new Error('WebGL2 context unavailable');
    const code=gl.getError();if(code!==gl.NO_ERROR)throw new Error('WebGL2 error '+code);
  }
  function shader(kind,name,source=bundle.stages[name].source) {
    const out=own(()=>gl.createShader(kind),s=>gl.deleteShader(s));
    gl.shaderSource(out,source);gl.compileShader(out);
    if(!gl.getShaderParameter(out,gl.COMPILE_STATUS))throw new Error(name+': '+gl.getShaderInfoLog(out));
    return out;
  }
  try{
    let textures=new Map();
    const buffers=new Map();
    const vao=own(()=>gl.createVertexArray(),v=>gl.deleteVertexArray(v));
    gl.bindVertexArray(vao);
    function allocate(){
      for(const desc of [...frame.textures,{name:'surface',scale:1,format:'Rgba8Unorm'}]) {
        const format=attachmentFormat(gl,desc.format);
        const texture=own(()=>gl.createTexture(),v=>gl.deleteTexture(v),targets);
        gl.bindTexture(gl.TEXTURE_2D,texture);
        const {w,h,kind}=extent(desc);
        gl.texStorage2D(gl.TEXTURE_2D,1,format,w,h);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
        textures.set(desc.name,{texture,w,h,kind,format});
      }
    }
    allocate();
    const storage=new Set(frame.passes.flatMap(p=>p.bindings.filter(b=>b.resource==='ReadOnlyStorage').map(b=>b.source)));
    const elements=new Map(),packets=new Set();
    for(const {draw} of frame.passes)if(draw.index16!=null){
      packets.add(draw.packed_count);
      if(!elements.has(draw.index16)){
        const buffer=own(()=>gl.createBuffer(),v=>gl.deleteBuffer(v));
        elements.set(draw.index16,elementBank(gl,buffer,words[draw.index16]));
      }
    }
    const packedWords=new Map();
    let boundary=new Uint32Array(1);
    for(const [name,data] of Object.entries(words)){
      if((elements.has(name)||packets.has(name))&&!frame.passes.some(p=>p.bindings.some(b=>b.source===name)))continue;
      if(storage.has(name)){
        const w=Math.min(data.length+1,limit),h=Math.ceil((data.length+1)/w);
        if(h>limit)throw new Error('Word texture exceeds WebGL2 limits');
        const texture=own(()=>gl.createTexture(),v=>gl.deleteTexture(v));
        gl.bindTexture(gl.TEXTURE_2D,texture);
        gl.texStorage2D(gl.TEXTURE_2D,1,gl.R32UI,w,h);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
        if(h>1 && boundary.length<w)boundary=new Uint32Array(w);
        const update=wordUploader(gl,texture,data.length,w,boundary);
        update(data);packedWords.set(name,update);
        textures.set(name,{texture,w,h});
        continue;
      }
      const buffer=own(()=>gl.createBuffer(),v=>gl.deleteBuffer(v));
      gl.bindBuffer(gl.UNIFORM_BUFFER,buffer);gl.bufferData(gl.UNIFORM_BUFFER,data,gl.DYNAMIC_DRAW);
      buffers.set(name,buffer);
    }
    let depthBuffers=new Map();
    function framebuffer(names,depth='Disabled') {
      const fb=own(()=>gl.createFramebuffer(),v=>gl.deleteFramebuffer(v),targets);
      gl.bindFramebuffer(gl.FRAMEBUFFER,fb);
      const attachments=names.map((target,i)=>{
        const attachment=gl.COLOR_ATTACHMENT0+i;
        gl.framebufferTexture2D(gl.FRAMEBUFFER,attachment,gl.TEXTURE_2D,textures.get(target).texture,0);
        return attachment;
      });
      if(depth!=='Disabled'){
        const {w,h,kind}=textures.get(names[0]);
        const key=[w,h,kind].join(':');
        let depthBuffer=depthBuffers.get(key);
        if(!depthBuffer){
          depthBuffer=own(()=>gl.createRenderbuffer(),v=>gl.deleteRenderbuffer(v),targets);
          gl.bindRenderbuffer(gl.RENDERBUFFER,depthBuffer);
          gl.renderbufferStorage(gl.RENDERBUFFER,gl.DEPTH_COMPONENT24,w,h);
          depthBuffers.set(key,depthBuffer);
          gl.bindRenderbuffer(gl.RENDERBUFFER,null);
        }
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.RENDERBUFFER,depthBuffer);
      }
      gl.drawBuffers(attachments);
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE)throw new Error('Unsupported WebGL2 framebuffer');
      return fb;
    }
    let surface=framebuffer(['surface']);
    let composite;
    function combine(regions,last){
      if(!composite){
        const texture=own(()=>gl.createTexture(),v=>gl.deleteTexture(v),targets);
        gl.bindTexture(gl.TEXTURE_2D,texture);
        gl.texStorage2D(gl.TEXTURE_2D,1,gl.RGBA8,width,height);
        const key=Symbol('composite');
        textures.set(key,{texture});
        composite=framebuffer([key]);
        textures.delete(key);
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER,surface);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,composite);
      for(const {x,y,width:w,height:h} of regions??[{x:0,y:0,width,height}])
        gl.blitFramebuffer(x,y,x+w,y+h,x,y,x+w,y+h,gl.COLOR_BUFFER_BIT,gl.NEAREST);
      if(last){
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,composite);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,surface);
        gl.blitFramebuffer(0,0,width,height,0,0,width,height,gl.COLOR_BUFFER_BIT,gl.NEAREST);
      }
    }
    function destination(p,depth){
      const fb=framebuffer(p.attachments.map(a=>a.target),depth);
      const target=textures.get(p.attachments[0].target);
      const v=p.viewport;
      return {fb,viewport:v?[v.x*width,v.y*height,v.width*width,v.height*height]:[0,0,target.w,target.h]};
    }
    const passes=frame.passes.map(p=>{
      const program=own(()=>gl.createProgram(),v=>gl.deleteProgram(v));
      const indexed=p.draw.index16==null?null:indexedVertex(bundle.stages[p.vertex],bundle.stages[p.fragment]);
      gl.attachShader(program,shader(gl.VERTEX_SHADER,p.vertex,indexed?.source));
      gl.attachShader(program,shader(gl.FRAGMENT_SHADER,p.fragment));
      gl.linkProgram(program);
      if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error('WebGL2 link: '+gl.getProgramInfoLog(program));
      gl.useProgram(program);
      const base=indexed?.base?gl.getUniformLocation(program,indexed.base):null;
      const resources=[];
      let unit=0,slot=0;
      for(const stage of [p.vertex,p.fragment])for(const item of bundle.stages[stage].resources){
        const binding=p.bindings.find(b=>b.slot===item.slot);
        if(!binding||item.group!==0)throw new Error('Inconsistent WebGL2 binding '+item.name);
        if(item.kind==='texture') {
          const location=gl.getUniformLocation(program,item.name);
          if(location===null) continue;
          const local=unit++, texture=textures.get(binding.source)?.texture;
          if(!texture) throw new Error('Unknown WebGL2 texture');
          gl.uniform1i(location,local);
          resources.push(()=>{gl.activeTexture(gl.TEXTURE0+local);gl.bindTexture(gl.TEXTURE_2D,textures.get(binding.source).texture);});
        } else {
          const index=gl.getUniformBlockIndex(program,item.name);
          if(index===gl.INVALID_INDEX) continue;
          const local=slot++, source=binding.source;
          const size=gl.getActiveUniformBlockParameter(program,index,gl.UNIFORM_BLOCK_DATA_SIZE);
          if(size>words[source].byteLength) throw new Error('WebGL2 uniform block too small: '+source);
          gl.uniformBlockBinding(program,index,local);
          resources.push(()=>gl.bindBufferBase(gl.UNIFORM_BUFFER,local,buffers.get(source)));
        }
      }
      const depth=p.depth??'Disabled';
      return {p,program,resources,depth,base,...destination(p,depth)};
    });
    gl.disable(gl.DITHER);gl.disable(gl.DEPTH_TEST);gl.disable(gl.CULL_FACE);
    gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);gl.blendEquation(gl.FUNC_ADD);
    check();
    return {close,
      resize(size){
        check();
        // Programs and packed word textures can dwarf the frame. Replace
        // just the attachments, retaining the old set on allocation failure.
        const old={width,height,textures,targets,depthBuffers};
        ({width,height}=size);
        textures=new Map(textures);targets=[];depthBuffers=new Map();
        try{
          const side=Math.min(limit,gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
          if(width>side||height>side||frame.textures.some(t=>{
            const {w,h}=extent(t);return w>side||h>side;
          }))throw new RangeError('WebGL2 render target limit');
          allocate();
          const next=framebuffer(['surface']);
          const outputs=passes.map(({p,depth})=>destination(p,depth));
          check();
          surface=next;composite=null;
          passes.forEach((pass,i)=>Object.assign(pass,outputs[i]));
        }catch(e){
          release(targets);
          ({width,height,textures,targets,depthBuffers}=old);
          throw e;
        }
        release(old.targets);
      },
      async flush(){gl.finish();check();},
      upload(name,data) {
        if(packets.has(name)&&words[name]!==data)words[name].set(data);
        if(elements.has(name)){
          gl.bindVertexArray(vao);
          elements.get(name).update(data);
        }
        if(packedWords.has(name)){packedWords.get(name)(data);check();return;}
        if(!buffers.has(name)&&(elements.has(name)||packets.has(name))){check();return;}
        gl.bindBuffer(gl.UNIFORM_BUFFER,buffers.get(name));
        gl.bufferSubData(gl.UNIFORM_BUFFER,0,data);
        check();
      },
      async draw(regions=null,last=true){
        check();gl.bindVertexArray(vao);
        // Naga negates clip Y to store logical row zero in GL row zero.
        // The reflection reverses winding before gl_FrontFacing is read.
        gl.frontFace(gl.CW);
        for(const {p,program,resources,fb,depth,base,viewport} of passes) {
          gl.bindFramebuffer(gl.FRAMEBUFFER,fb);
          gl.disable(gl.SCISSOR_TEST);
          if(depth!=='Disabled'){
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.depthMask(depth!=='Test');
            if(depth==='Clear'){
              gl.clearDepth(1);
              gl.clear(gl.DEPTH_BUFFER_BIT);
            }
          }else if(depthBuffers.size)gl.disable(gl.DEPTH_TEST);
          for(const [i,attachment] of p.attachments.entries())if(!attachment.load){
            if(textures.get(attachment.target).format===gl.R32UI)
              gl.clearBufferuiv(gl.COLOR,i,[attachment.rgba,0,0,0]);
            else gl.clearBufferfv(gl.COLOR,i,rgba(attachment.rgba));
          }
          gl.enable(gl.SCISSOR_TEST);gl.viewport(...viewport);gl.scissor(...viewport);
          if(p.blend)gl.enable(gl.BLEND);else gl.disable(gl.BLEND);
          gl.useProgram(program);for(const bind of resources)bind();
          if(p.draw.index16!=null){
            drawIndexed(gl,elements.get(p.draw.index16),words[p.draw.packed_count],base);
            continue;
          }
          const count=p.draw.packed_count===null?p.draw.instances:words[p.draw.packed_count][0];
          gl.drawArraysInstanced(p.topology==='Triangles'?gl.TRIANGLES:gl.TRIANGLE_STRIP,0,p.draw.vertices,count);
        }
        gl.disable(gl.SCISSOR_TEST);
        if(depthBuffers.size){gl.disable(gl.DEPTH_TEST);gl.depthMask(true);}
        if(regions||!last)combine(regions,last);
        if(!last){check();return;}
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,surface);gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,null);
        gl.blitFramebuffer(0,0,width,height,0,height,width,0,gl.COLOR_BUFFER_BIT,gl.NEAREST);
        check();
      },
      async pixels(){
        const out=new Uint8Array(width*height*4);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,surface);
        gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,out);
        check();return out;
      },
    };
  }catch(e){close();throw e;}
}
