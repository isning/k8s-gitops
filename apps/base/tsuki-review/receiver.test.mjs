import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {handle, verifySignature} from './receiver.mjs';

test('private repository delivery, repository-scoped credential, and owner-only fork review', async t => {
  const opaque = crypto.randomUUID();
  const key = crypto.generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey;
  Object.assign(process.env, {
    GITHUB_APP_ID:'12', GITHUB_WEBHOOK_SECRET: crypto.randomUUID(),
    GITHUB_APP_PRIVATE_KEY_PATH:'mock-app', KUBERNETES_TOKEN_PATH:'mock-sa',
    OCR_ALLOWED_ASSOCIATIONS:'OWNER', OCR_COMMANDS:'/tsuki-review', OCR_PROVIDERS:'github',
    OCR_JOB_IMAGE:'mock', OCR_LLM_URL:'https://llm.isning.moe/v1', OCR_LLM_MODEL:'mock',
  });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p, ...a) =>
    p === 'mock-app' ? key : p === 'mock-sa' ? crypto.randomUUID() : read(p, ...a));
  const jobs = [], secrets = [], tokens = [];
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    if (url.endsWith('/permission')) return Response.json({permission:'read'});
    if (url.endsWith('/installation')) return Response.json({id:123});
    if (url.endsWith('/access_tokens')) {
      tokens.push(JSON.parse(opts.body));
      return Response.json({token:opaque});
    }
    if (url.endsWith('/pulls/8')) return Response.json(pr);
    if (url.includes('/jobs/')) return new Response(null,{status:404});
    if (url.endsWith('/jobs')) {
      const job = JSON.parse(opts.body);
      jobs.push(job);
      return Response.json({metadata:{name:job.metadata.name,uid:'job-uid'}});
    }
    if (url.endsWith('/secrets')) {
      secrets.push(JSON.parse(opts.body));
      return Response.json({});
    }
    throw Error('Unexpected request to mock');
  });
  const repository = {full_name:'isning/private-example',private:true};
  const pr = {user:{type:'User'},base:{ref:'main'},head:{repo:repository,sha:'a'.repeat(40)}};
  const emit = action => handle('github','pull_request',{action,repository,number:8,pull_request:pr});
  pr.draft = true;
  await emit('opened');
  assert.equal(tokens.length,0);
  pr.draft = false;
  await emit('ready_for_review');
  assert.deepEqual(tokens,[{repositories:['private-example']}]);
  assert.ok(!JSON.stringify(jobs).includes(opaque));
  const spec = jobs[0].spec.template.spec;
  assert.equal(spec.automountServiceAccountToken,false);
  assert.equal(spec.containers[0].env.find(e=>e.name==='GIT_TOKEN').valueFrom.secretKeyRef.name,secrets[0].metadata.name);
  assert.equal(secrets[0].metadata.ownerReferences[0].uid,'job-uid');
  await emit('synchronize');
  pr.head.repo = {full_name:'other/private-example'};
  await emit('opened');
  const comment = (login, body = '/tsuki-review') => handle('github','issue_comment',{action:'created', repository,
    issue:{number:8,pull_request:{},state:'open'},
    comment:{user:{login,type:'User'},body,author_association:'OWNER'}});
  await comment('anyone');
  await comment('isning', '/ocr');
  assert.equal(jobs.length,2);
  assert.equal(tokens.length,2);
  await comment('isning');
  assert.equal(jobs.length,3);
  assert.equal(secrets.length,3);
  const label = (name,login) => handle('github','pull_request',{action:'labeled',
    repository, label:{name},sender:{type:'User',login},
    pull_request:{...pr,number:8,state:'open'}}, 'test-delivery');
  await label('tsuki-assigned','isning');
  await label('tsuki-review','reader');
  assert.equal(jobs.length,3);
  await label('tsuki-review','isning');
  assert.equal(jobs.length,4);
  assert.match(jobs[3].metadata.name,/^ocr-label-/);
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  const body = Buffer.from('{"action":"opened"}');
  const sig = 'sha256='+crypto.createHmac('sha256',secret).update(body).digest('hex');
  assert.ok(verifySignature(secret,body,sig));
  assert.ok(!verifySignature(secret,Buffer.from('{}'),sig));
});
