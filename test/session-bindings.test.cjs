'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createSessionBindings}=require('../session-bindings.cjs');
test('bindings survive reload, tombstones, and a truncated final line',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agy-bindings-'));
  const file=path.join(dir,'bindings.jsonl');
  try{
    const first=createSessionBindings(file);
    await first.set('dsh-1','acp-1');
    await fs.appendFile(file,'{"partial"');
    const second=createSessionBindings(file);
    assert.equal(await second.get('dsh-1'),'acp-1');
    await second.remove('dsh-1');
    assert.equal(await createSessionBindings(file).get('dsh-1'),undefined);
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});

