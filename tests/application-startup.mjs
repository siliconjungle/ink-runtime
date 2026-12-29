import assert from 'node:assert/strict';
import {test} from 'node:test';
import {copyFile,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

test('the distributed page shows work before the model loads and surfaces import errors',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ink-loading-page-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const text=await readFile(new URL('../hosts/application/web/index.html',import.meta.url),'utf8');
  const code=text.split('<script type="module">')[1].split('</script>')[0];
  assert.match(text,/id="loading" role="status"/);
  const nodes={loading:{},stage:{},error:{},surface:{style:{},getAttribute:()=> '10000',setAttribute(k,v){this[k]=v;}}};
  const fake={document:{getElementById:id=>nodes[id]},location:'https://example.invalid/'};
  for(const [name,value] of Object.entries(fake)){
    const prior=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>prior?Object.defineProperty(globalThis,name,prior):delete globalThis[name]);
  }
  await writeFile(join(dir,'entry.mjs'),code);
  const entry=pathToFileURL(join(dir,'entry.mjs'));
  await writeFile(join(dir,'manifest.mjs'),'export default {size:{width:640,height:480}};');
  await writeFile(join(dir,'application.mjs'),`
    export async function createApplication(surface,options){
      options.onStartup('graphics');
      surface.started=options;
    }`);
  await import(entry.href);
  assert.match(nodes.stage.textContent,/graphics/);
  assert.ok(!nodes.loading.hidden);
  assert.equal(nodes.surface.started.presentationTimeoutMs,10000);
  nodes.surface.started.onStartup('ready');
  assert.equal(nodes.loading.hidden,true);
  assert.equal(nodes.surface['aria-busy'],'false');
  nodes.surface.started.onFault({operation:'Device',message:'failed replacement'});
  assert.equal(nodes.error.textContent,'failed replacement');
  await writeFile(join(dir,'broken.mjs'),code.replace('./manifest.mjs','./absent.mjs'));
  nodes.loading.hidden=false;
  await import(pathToFileURL(join(dir,'broken.mjs')));
  assert.match(nodes.error.textContent,/absent/);
  assert.equal(nodes.loading.hidden,true);
});

test('a stalled page can redraw once or explicitly restart in WebGL with its original URL',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ink-stall-page-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const html=await readFile(new URL('../hosts/application/web/index.html',import.meta.url),'utf8');
  const code=html.split('<script type="module">')[1].split('</script>')[0];
  assert.match(html,/id="fallback" hidden/);
  const page=pathToFileURL(join(dir,'entry.mjs'));
  const moves=[];
  const location={href:'https://example.invalid/play/?character=salem&api=webgpu#book',
    toString(){return this.href;},replace(url){moves.push(url);this.href=url;}};
  let label,focused;
  const control=id=>({hidden:true,focus(){focused=id;}});
  const nodes={loading:{},stage:{},error:{},redraw:control('redraw'),fallback:control('fallback'),
    surface:{...control('surface'),style:{},setAttribute(k,v){this[k]=v;},
      getAttribute:k=>k==='data-ink-webgl2-recovery'?label:null}};
  for(const [name,value] of Object.entries({document:{getElementById:id=>nodes[id]},location})){
    const prior=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>prior?Object.defineProperty(globalThis,name,prior):delete globalThis[name]);
  }
  await writeFile(page,code);
  await writeFile(join(dir,'manifest.mjs'),'export default {size:{width:640,height:480},web_graphics:"both"};');
  await writeFile(join(dir,'application.mjs'),'export function createApplication(surface,options){surface.started=options;}');
  await import(page.href);
  const {redraw,fallback,surface}=nodes;
  const {onStall}=surface.started;
  let draws=0;
  onStall(()=>{draws++;});
  assert.equal(fallback.hidden,true,'plain apps have no cold-start policy');
  await redraw.onclick();
  label='Open saved session';
  let resume;
  onStall(()=>new Promise(done=>{draws++;resume=done;}));
  assert.equal(focused,'redraw');
  assert.equal(fallback.textContent,label);
  const stale=fallback.onclick,again=redraw.onclick;
  const pending=again();
  assert.ok(redraw.hidden&&fallback.hidden);
  stale();await again();
  resume();await pending;
  assert.equal(draws,2);
  assert.equal(focused,'surface');
  assert.deepEqual(moves,[]);
  onStall(()=>{throw Error('Overdue');});
  await redraw.onclick();
  assert.equal(nodes.error.textContent,'Overdue');
  assert.ok(redraw.hidden&&!fallback.hidden);
  assert.equal(focused,'fallback');
  const restart=fallback.onclick;
  stale();restart();restart();
  assert.deepEqual(moves,['https://example.invalid/play/?character=salem&api=webgl2#book']);
  await import(page.href+'?again');
  assert.equal(surface.started.api,'webgl2');
  surface.started.onStall(()=>{throw Error('Still stalled');});
  await redraw.onclick();
  assert.equal(fallback.hidden,true);
  assert.equal(moves.length,1);
});

test('startup waits for presentation, reports failure and finishes exactly once',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ink-startup-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const [name,value] of Object.entries({document:{},cancelAnimationFrame(){}})){
    const prior=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>prior?Object.defineProperty(globalThis,name,prior):delete globalThis[name]);
  }
  await copyFile(new URL('../hosts/application/web/application.mjs',import.meta.url),join(dir,'application.mjs'));
  const closed='class {close(){}}';
  for(const [name,source] of Object.entries({
    manifest:'export default {title:"Test"};',
    assets:'export const AssetStore='+closed,
    platform:'export const AudioHost='+closed+', BrowserStorage='+closed+', connectInput=()=>({close(){}});',
    device:`export async function createDevice(canvas,assets,{onBuffersReady}){
      onBuffersReady();
      return {flush:show=>show?canvas.submit():undefined,close(){},
        get stalled(){return canvas.stalled;},redraw(){canvas.stalled=false;return canvas.submit();}};
    }`,
    'model-host':`export const replay=()=>{};
      export async function createModel({present,onFault}){
        return {close(){},async step(show){
          if(show)try{await present();}catch(e){onFault('Present',e.message);}
          return {present:show};
        }};
      }`,
  }))await writeFile(join(dir,name+'.mjs'),source);
  const {createApplication}=await import(pathToFileURL(join(dir,'application.mjs')));
  const events=[],errors=[];
  const canvas={submit:async()=>{throw Error('lost');}};
  const options={autostart:false,onStartup:x=>events.push(x),onFault:x=>errors.push(x)};
  const app=await createApplication(canvas,options);
  await app.step(false);
  await app.step(true);
  assert.deepEqual(errors,[{operation:'Present',message:'lost'}]);
  canvas.submit=()=>false;
  await app.step(true);
  assert.deepEqual(events,['assets','graphics','model']);
  let release;
  canvas.submit=()=>new Promise(resolve=>{release=resolve;});
  const pending=app.step(true);
  assert.deepEqual(events,['assets','graphics','model']);
  release();
  await pending;
  canvas.submit=()=>{};
  await app.step(true);
  await app.close();
  const phases=[];
  let redraw,draws=0;
  canvas.stalled=true;
  canvas.submit=async()=>{draws++;throw Error('GPU submission timed out');};
  const stalled=await createApplication(canvas,{...options,presentationTimeoutMs:100,
    onStartup:x=>phases.push(x),onStall:retry=>{redraw=retry;}});
  await stalled.step(true);
  assert.equal(errors.at(-1).operation,'Present');
  await assert.rejects(stalled.step(true),/suspended/);
  assert.equal(draws,1);
  assert.deepEqual(phases,['assets','graphics','model']);
  canvas.submit=async()=>{draws++;return true;};
  await redraw();
  assert.deepEqual(phases,['assets','graphics','model','ready']);
  await assert.rejects(redraw(),/retry unavailable/);
  assert.equal(draws,2);
  await stalled.step(true);
  assert.equal(draws,3);
  await stalled.close();
  const offline=await createApplication(canvas,{...options,live:false});
  await offline.step(true);
  await offline.close();
  assert.deepEqual(events,['assets','graphics','model','ready']);
});
