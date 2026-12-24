import assert from 'node:assert/strict';
import {copyFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

test('portable half precision degrades only when explicitly permitted', async t => {
  const dir=await mkdtemp(join(tmpdir(),'ink-textures-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(new URL('../hosts/application/web/gl.mjs',import.meta.url),join(dir,'gl.mjs'));
  for(const name of ['stages','manifest'])
    await writeFile(join(dir,name+'.mjs'),'export default {};');
  const {attachmentFormat}=await import(pathToFileURL(join(dir,'gl.mjs')));
  const gl={RGBA8:0x8058,RGBA16F:0x881a,getExtension:()=>null};
  const optional='Rgba16FloatOr8Unorm';
  assert.equal(attachmentFormat(gl,'Rgba8Unorm'),gl.RGBA8);
  assert.equal(attachmentFormat(gl,optional),gl.RGBA8);
  assert.throws(()=>attachmentFormat(gl,'Rgba16Float'),/unavailable/);
  for(const supported of ['EXT_color_buffer_half_float','EXT_color_buffer_float']){
    gl.getExtension=name=>name===supported?{}:null;
    assert.equal(attachmentFormat(gl,optional),gl.RGBA16F);
    assert.equal(attachmentFormat(gl,'Rgba16Float'),gl.RGBA16F);
    assert.equal(attachmentFormat(gl,'Rgba8Unorm'),gl.RGBA8);
  }
  assert.throws(()=>attachmentFormat(gl,'bad'),/Unknown/);
});
