// Optional browser measurements for Ink applications. The program owns
// recording policy, waiting/loading state, labels and the retained history.
// No GL or queue prototype is modified. Keep no copy of uploaded data.
const word=n=>Number.isFinite(n)&&n>0?Math.min(0xffffffff,Math.round(n)):0;
const micros=ms=>word(ms*1000);

function bytes(source,offset=0,length=0) {
  if(!source)return 0;
  const size=source.BYTES_PER_ELEMENT||1;
  return length?length*size:Math.max(0,source.byteLength-offset*size);
}
function imageBytes(gl,name,args) {
  const sub=name.startsWith('texSub'),volume=name.endsWith('3D');
  const index=volume?(sub?10:9):8;
  if(args.length<=index){
    const image=args.at(-1);
    return image?.width*image?.height*4;
  }
  const data=args[index];
  if(!data||typeof data==='number')return 0;
  const fmt=args[index-2],type=args[index-1];
  const channels=fmt===gl.RED||fmt===gl.RED_INTEGER?1:fmt===gl.RG||fmt===gl.RG_INTEGER?2:
    fmt===gl.RGB||fmt===gl.RGB_INTEGER?3:4;
  const size=type===gl.FLOAT||type===gl.UNSIGNED_INT||type===gl.INT?4:
    type===gl.HALF_FLOAT||type===gl.SHORT||type===gl.UNSIGNED_SHORT?2:1;
  const i=sub?(volume?5:4):3;
  return args[i]*args[i+1]*(volume?args[i+2]:1)*channels*size;
}

export function observeUploads(target,gpu,current,now=()=>performance.now()) {
  const restores=[];
  const names=gpu?['writeBuffer']:['texImage2D','texSubImage2D','texImage3D','texSubImage3D','bufferData','bufferSubData'];
  for(const name of names){
    const method=target[name];
    if(typeof method!=='function')continue;
    const own=Object.getOwnPropertyDescriptor(target,name);
    const texture=name.startsWith('tex');
    const wrapper=function(...args){
      const row=current();
      if(!row)return method.apply(this,args);
      const start=now(),value=method.apply(this,args);
      const elapsed=micros(now()-start);
      const n=word(texture?imageBytes(target,name,args):name==='bufferData'?
        (typeof args[1]==='number'?0:bytes(args[1],args[3],args[4])):bytes(args[2],args[3],args[4]));
      if(n){
        row[13]=word(row[13]+n);
        if(elapsed>=500||n>=262144){
          const i=texture?17:14;
          row[i]++;row[i+1]=word(row[i+1]+elapsed);row[i+2]=word(row[i+2]+n);
        }
      }
      return value;
    };
    try{
      Object.defineProperty(target,name,{value:wrapper,writable:true,configurable:true});
      restores.push(()=>{
        if(target[name]!==wrapper)return;
        if(own)Object.defineProperty(target,name,own);
        else delete target[name];
      });
    }catch{/* A protected context can still provide callback timings. */}
  }
  return ()=>{for(const restore of restores)restore();};
}

// Only submit a timer when there is no outstanding query. Poll without
// blocking. A disjoint result or device loss invalidates the whole sample.
function timer(gl,send) {
  const ext=gl.getExtension?.('EXT_disjoint_timer_query_webgl2');
  if(!ext)return null;
  const target=ext.TIME_ELAPSED_EXT;
  let pending;
  const discard=()=>{
    if(pending)gl.deleteQuery(pending.query);
    pending=null;
  };
  return {
    begin(sequence){
      if(pending||gl.getQuery(target,gl.CURRENT_QUERY))return;
      const query=gl.createQuery();
      if(query){
        gl.beginQuery(target,query);
        pending={sequence,query,open:true};
      }
    },
    end(){
      if(pending?.open){gl.endQuery(target);pending.open=false;}
    },
    poll(){
      if(!pending||pending.open)return;
      const {query,sequence}=pending;
      const ready=gl.getQueryParameter(query,gl.QUERY_RESULT_AVAILABLE);
      if(gl.getParameter(ext.GPU_DISJOINT_EXT)){discard();return;}
      if(!ready)return;
      const ns=gl.getQueryParameter(query,gl.QUERY_RESULT);
      if(Number.isFinite(ns)&&ns>=0)send([1,3,sequence,word(ns/1000)]);
      discard();
    },
    close(){this.end();discard();},
  };
}

// The live host supplies exact callback timestamps and the sequence used
// for step(). Return only completed intervals in the *next* input packet.
export function createTimer(device,send,clock=()=>performance.now(),page=document) {
  const gpu=device.api==='webgpu';
  let row,last,hardware,restore,query,start,draw,closed=false;
  // Drivers can revoke the optional timer while the graphics context is
  // being replaced. Keep the draw and CPU timings usable in that case.
  function measure(action,sequence) {
    if(!query)return;
    try{query[action](sequence);}
    catch{
      try{query.close();}catch{/* Query objects from a lost device are invalid. */}
      query=null;
    }
  }
  function detach(){
    restore?.();restore=null;
    measure('close');query=null;hardware=null;
  }
  function boundary(){
    if(!closed&&(row||last))send([1,1]);
    row=last=null;
    detach();
  }
  page.addEventListener('visibilitychange',boundary);
  return {
    boundary,
    begin(time,sequence){
      const current=device.hardware;
      if(closed||page.hidden||!device.available||!current){boundary();return;}
      if(hardware!==current){
        if(hardware)boundary();
        hardware=current;
        restore=observeUploads(gpu?current.queue:current,gpu,()=>row,clock);
        if(!gpu){
          try{query=timer(current,send);}catch{query=null;}
        }
      }
      if(last){
        const elapsed=micros(time-last.start);
        if(elapsed){last.data[5]=elapsed;send(last.data);}
        else send([1,1]);
        last=null;
      }
      measure('poll');
      start=clock();
      const ms=Math.floor(time);
      row=[1,2,sequence,word(ms),micros(time-ms),0,0,0,gpu?1:2,0,0,0,0,0,0,0,0,0,0,0];
      draw={start:time};
    },
    async present(){
      if(!row)return device.flush(true);
      const current=row,begin=clock();
      current[6]=micros(begin-start);
      measure('begin',current[2]);
      let submitted;
      try{submitted=await device.flush(true);}
      finally{measure('end');}
      if(submitted===false)return false;
      if(row===current&&device.available){
        current[7]=micros(clock()-begin);
        draw.data=current;
      }
    },
    finish(width,height,canvas){
      if(row&&draw.data===row){
        row[9]=width;row[10]=height;
        row[11]=canvas.width;row[12]=canvas.height;
        last=draw;
      }
      row=draw=null;
    },
    close(){
      closed=true;
      boundary();
      page.removeEventListener('visibilitychange',boundary);
    },
  };
}

const ms=v=>Number(v)/1000;
function frameRow(row) {
  const update=ms(row.update),draw=ms(row.draw);
  return {id:Number(row.id),start:Number(row.start),segment:Number(row.segment),initial:row.initial,
    area:row.area,biome:row.biome,art:row.art.map(Number),output:row.output.map(Number),backend:row.backend,
    interval:ms(row.interval),update,sort:null,draw,cpu:ms(Number(row.update)+Number(row.draw)),splats:null,
    gpu:row.gpu.length?ms(row.gpu[0]):null,uploadBytes:Number(row.uploadBytes),
    marks:row.marks.map(m=>({name:m.name,count:Number(m.count),ms:ms(m.us),bytes:Number(m.bytes)}))};
}
function stats(data) {
  const sampleSize=Number(data.sampleSize);
  return {count:Number(data.count),sampleSize,worst:data.worst.map(frameRow),
    median:sampleSize?ms(data.median):null,p95:sampleSize?ms(data.p95):null,
    p99:sampleSize?ms(data.p99):null,peak:data.worst.length?ms(data.peak):null};
}
// Convert the typed, integer-microsecond event to the version 1 report.
// Integrated application steps have no separate sort or splat counter.
export function asTrace(data) {
  return {version:1,capacity:Number(data.capacity),keep:Number(data.keep),initial:Number(data.initial),
    recent:data.recent.map(frameRow),postLoad:data.loaded.length?stats(data.loaded[0]):null,...stats(data.all)};
}

// An exported report opens locally without network, fonts, or the game.
// Only numeric fields and escaped text enter the table. No asset contents.
const escapeText=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const display=n=>n==null?'—':n.toFixed(1);
function size(n) {
  return n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KiB':(n/1048576).toFixed(2)+' MiB';
}
function sheet(id,data) {
  const metrics=[['Frames',data.count],['Median',display(data.median)+' ms'],['p95',display(data.p95)+' ms'],
    ['p99',display(data.p99)+' ms'],['Longest',display(data.peak)+' ms']];
  const rows=data.worst.map(row=>{
    const marks=row.marks.map(m=>escapeText(m.name)+(m.count>1?' ×'+m.count:'')+
      (m.ms?' · '+display(m.ms)+' ms':'')+(m.bytes?' · '+size(m.bytes):''));
    if(row.initial)marks.unshift('<strong>Initial load</strong>');
    const times=[row.interval,row.cpu,row.update,row.sort,row.draw,row.gpu].map(n=>'<td>'+display(n)+'</td>').join('');
    return '<tr><th scope="row">'+row.id+'</th><td>'+escapeText(row.area)+'<small>'+
      escapeText(row.backend)+' · '+row.art.join(' × ')+'</small></td>'+times+
      '<td>'+size(row.uploadBytes)+'</td><td>'+(marks.join('<br>')||'—')+'</td></tr>';
  }).join('');
  return '<article id="'+id+'"><section>'+metrics.map(([label,value])=>
    '<div>'+label+'<b>'+value+'</b></div>').join('')+'</section><p>Percentiles cover the latest '+
    data.sampleSize+' intervals. The longest frames span the whole recording.</p><h2>Slowest frames</h2>'+
    '<div class="scroll"><table><thead><tr>'+['Frame','Place','Interval','CPU','Update','Sort','Draw','GPU','Uploads','Activity']
    .map(name=>'<th scope="col">'+name+'</th>').join('')+'</tr></thead><tbody>'+rows+'</tbody></table></div></article>';
}
export function html(data,title='Ink') {
  const omit=data.postLoad?'<input id="omit" type="checkbox"><label for="omit">Show only frames after initial material loading</label>'+
    '<small>'+data.initial+' initial intervals. Later area changes stay visible.</small>':'';
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeText(title)} · Frame report</title><style>
*{box-sizing:border-box}body{margin:auto;padding:clamp(16px,4vw,58px);max-width:1540px;background:#f8f2df;color:#271f29;font:15px/1.5 system-ui}
header{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;border-bottom:3px double #988567;padding-bottom:16px}
h1,h2{font-family:Georgia,serif;margin:4px 0 12px}h1{font-size:clamp(28px,4vw,46px)}strong{color:#79442b}
a{padding:10px 16px;border-radius:5px;background:#283d42;color:#fff;text-decoration:none}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-top:22px}
section b{display:block;font:30px Georgia,serif;color:#145452}section div:last-child b{color:#8b3125}
small{display:block;color:#514652;font-size:13px}.scroll{overflow:auto;max-height:68vh}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td,th{padding:10px 12px;text-align:right;vertical-align:top;border-top:1px solid #dacdb2;white-space:nowrap}
td:nth-child(2),td:last-child,th:nth-child(2),th:last-child{text-align:left}
thead th{background:#2d3335;color:#fff7e5;position:sticky;top:0}tbody tr:nth-child(even){background:#eee6d1}
td:last-child{white-space:normal;min-width:180px}footer{max-width:84ch}
#loaded,#omit:checked~#all{display:none}#omit:checked~#loaded{display:block}
#omit{margin:20px 8px 0 0;accent-color:#135755}label{cursor:pointer;font-weight:600}
@media print{.scroll{max-height:none;overflow:visible}a{display:none}td,th{padding:3px}}
</style><header><div><strong>${escapeText(title)}</strong><h1>Frame report</h1></div>
<a id="save" download="ink-frames.json">Save frame data</a></header>
${omit}${sheet('all',data)}${data.postLoad?sheet('loaded',data.postLoad):''}
<footer><p>All times are in milliseconds. One refresh takes 16.67 ms at 60 Hz or 8.33 ms at 120 Hz.
Each frame owns the interval to the next callback during play. Menus and hidden tabs break the recording.</p>
<p>Update includes the simulation and preparing commands. Draw includes submission and queue waits.
CPU is the total of these two wall times. GPU samples can overlap CPU work. A dash means no separate measurement.
Uploads estimate the bytes sent through the graphics context.</p></footer>
<script type="application/json" id="trace">${JSON.stringify(data).replaceAll('<','\\u003c')}</script>
<script>document.getElementById('save').href=URL.createObjectURL(new Blob([document.getElementById('trace').textContent],{type:'application/json'}))</script></html>`;
}
export function download(snapshot,title) {
  const blob=new Blob([html(asTrace(snapshot),title)],{type:'text/html;charset=utf-8'});
  const url=URL.createObjectURL(blob);
  try {
    const link=document.createElement('a');
    link.href=url;
    link.download='ink-frames-'+new Date().toISOString().slice(0,19).replaceAll(':','-')+'.html';
    link.click();
  } finally {
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
}
