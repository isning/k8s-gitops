import test from 'node:test';
import assert from 'node:assert/strict';
import {publish,safeFix,toInlineComments} from './post-review.mjs';
const f={path:'lib.js',start_line:2,end_line:3,existing_code:'  old\n  value',suggestion_code:'  newValue',content:'Replace this'};
const sha='a'.repeat(40);
test('suggestions require matching code including whitespace and preserve multi-line range',()=>{
  assert.equal(safeFix(f,'first\n old\n  value'),'');
  assert.equal(safeFix({...f,suggestion_code:f.existing_code},'first\n'+f.existing_code),'');
  const fix=safeFix(f,'first\n'+f.existing_code);
  assert.equal(fix,'  newValue');
  const [c]=toInlineComments([{...f,suggestion_code:fix}]);
  assert.deepEqual([c.start_line,c.line,c.side,c.start_side],[2,3,'RIGHT','RIGHT']);
  assert.ok(c.body.includes('```suggestion\n  newValue\n```'));
});
for (const mode of ['normal','422','stale','503','empty']) test(mode,async t=>{
  const writes=[];
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    if(!opts.method) return Response.json({state:'open',head:{sha:mode==='stale'?'b':sha}});
    assert.equal(url,'https://api.github.com/repos/isning/test/pulls/1/reviews');
    writes.push(JSON.parse(opts.body));
    if(writes.length===1 && ['422','503'].includes(mode)) return new Response('',{status:Number(mode)});
    return Response.json({id:42});
  });
  const call=()=>publish({api:'https://api.github.com',provider:'github',repo:'isning/test',pr:1,sha,
    inline:mode==='empty'?[]:toInlineComments([f]),summary:n=>'Tsuki '+n});
  if(['stale','503'].includes(mode)){
    await assert.rejects(call);
    assert.equal(writes.length,mode==='stale'?0:1);
    return;
  }
  const n=await call();
  assert.equal(writes.length,mode==='422'?2:1);
  assert.equal(n,mode==='normal'?1:0);
  assert.deepEqual(writes.at(-1),{commit_id:sha,event:'COMMENT',body:'Tsuki '+n,comments:n?toInlineComments([f]):[]});
});
