import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  deriveEnvelopeKey,
  handle,
  openEnvelope,
  resetMetrics,
  resetSecrets,
  verifySignature,
} from './receiver.mjs';

test('encrypted workflow_dispatch forwarding, check runs, and owner-only fork review', async t => {
  resetSecrets();
  resetMetrics();
  const targetToken = crypto.randomUUID();
  const runnerToken = crypto.randomUUID();
  const pair = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
  const pkcs1Pem = pair.privateKey.export({type: 'pkcs1', format: 'pem'});
  const pkcs8CrLfPem = pair.privateKey.export({type: 'pkcs8', format: 'pem'}).replace(/\n/g, '\r\n') + '\r\n';

  // Canonical key derivation produces identical keys across PKCS#1 vs PKCS#8 and LF vs CRLF.
  assert.deepEqual(deriveEnvelopeKey(pkcs1Pem), deriveEnvelopeKey(pkcs8CrLfPem));

  Object.assign(process.env, {
    GITHUB_APP_ID: '12',
    GITHUB_WEBHOOK_SECRET: crypto.randomUUID(),
    GITHUB_APP_PRIVATE_KEY_PATH: 'mock-app',
    OCR_ALLOWED_ASSOCIATIONS: 'OWNER',
    OCR_COMMANDS: '/tsuki-review',
    OCR_PROVIDERS: 'github',
    TSUKI_RUNNER_REPO: 'isning/tsuki-review',
    TSUKI_RUNNER_WORKFLOW: 'review.yml',
    TSUKI_RUNNER_REF: 'main',
  });

  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p, ...a) => (p === 'mock-app' ? pkcs1Pem : read(p, ...a)));

  const tokens = [], dispatches = [], checkCreates = [], checkPatches = [];
  let checkStatus = 201;
  let failNextDispatch = false;

  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    if (url.endsWith('/permission')) return Response.json({permission: 'read'});
    if (url.endsWith('/repos/isning/private-example/installation')) return Response.json({id: 123});
    if (url.endsWith('/repos/isning/tsuki-review/installation')) return Response.json({id: 123});
    if (url.endsWith('/access_tokens')) {
      const req = JSON.parse(opts.body);
      tokens.push(req);
      const tok = req.repositories[0] === 'tsuki-review' ? runnerToken : targetToken;
      return Response.json({token: tok});
    }
    if (url.includes('/pulls/8/reviews?')) return Response.json([]);
    if (url.endsWith('/pulls/8')) return Response.json(pr);
    if (url.endsWith('/check-runs') && opts.method === 'POST') {
      checkCreates.push(JSON.parse(opts.body));
      if (checkStatus !== 201) return new Response('forbidden', {status: checkStatus});
      return new Response(JSON.stringify({id: 700 + checkCreates.length}), {status: 201});
    }
    if (url.includes('/check-runs/') && opts.method === 'PATCH') {
      checkPatches.push(JSON.parse(opts.body));
      return Response.json({id: 701});
    }
    if (url.endsWith('/repos/isning/tsuki-review/actions/workflows/review.yml/dispatches')) {
      if (failNextDispatch) {
        failNextDispatch = false;
        return new Response('dispatch failed', {status: 500});
      }
      dispatches.push({auth: opts.headers.Authorization, body: JSON.parse(opts.body)});
      return new Response(null, {status: 204});
    }
    throw Error(`Unexpected request to mock: ${opts.method || 'GET'} ${url}`);
  });

  const repository = {full_name: 'isning/private-example', private: true};
  const pr = {
    number: 8,
    state: 'open',
    title: 'secret title',
    body: 'secret body',
    user: {type: 'User'},
    base: {ref: 'main'},
    head: {repo: repository, sha: 'a'.repeat(40)},
  };
  const emit = action => handle('github', 'pull_request', {action, repository, number: 8, pull_request: pr});

  pr.draft = true;
  await emit('opened');
  assert.equal(dispatches.length, 0);

  pr.draft = false;
  await emit('ready_for_review');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].auth, `Bearer ${runnerToken}`);
  assert.equal(dispatches[0].body.ref, 'main');

  // Verify raw dispatch envelope leaks ZERO private repo metadata in cleartext.
  const rawEnvelope = dispatches[0].body.inputs.envelope;
  assert.ok(!rawEnvelope.includes('private-example'));
  assert.ok(!rawEnvelope.includes('aaaaaaa'));
  assert.ok(!rawEnvelope.includes(targetToken));

  // Runner decrypts with PKCS#8 CRLF-formatted key from GitHub Actions Secret.
  const opened = openEnvelope(rawEnvelope, deriveEnvelopeKey(pkcs8CrLfPem));
  assert.equal(opened.repo, 'isning/private-example');
  assert.equal(opened.pr, 8);
  assert.equal(opened.isPrivate, true);
  assert.equal(opened.head, pr.head.sha);
  assert.equal(opened.checkRunId, '701');
  assert.equal(checkCreates.length, 1);
  assert.equal(checkCreates[0].status, 'in_progress');

  // Tampered ciphertext is rejected by AES-GCM auth tag.
  assert.throws(() => openEnvelope(`${rawEnvelope.slice(0, -2)}ab`, deriveEnvelopeKey(pkcs8CrLfPem)));

  // Duplicate automatic synchronize for identical head SHA within TTL is deduplicated.
  await emit('synchronize');
  assert.equal(dispatches.length, 1);

  // New head SHA with 403 on check-runs degrades gracefully and still dispatches.
  pr.head = {...pr.head, sha: 'b'.repeat(40)};
  checkStatus = 403;
  await emit('synchronize');
  assert.equal(dispatches.length, 2);
  const openedNoCheck = openEnvelope(dispatches[1].body.inputs.envelope, deriveEnvelopeKey(pkcs8CrLfPem));
  assert.equal(openedNoCheck.checkRunId, undefined);
  checkStatus = 201;

  // Fork PRs skip automatic review; only owner `/tsuki-review` or writer `tsuki-review` label runs.
  pr.head = {repo: {full_name: 'other/private-example'}, sha: 'c'.repeat(40)};
  await emit('opened');
  assert.equal(dispatches.length, 2);

  const comment = (login, body = '/tsuki-review focus on auth') => handle('github', 'issue_comment', {
    action: 'created',
    repository,
    issue: {number: 8, pull_request: {}, state: 'open'},
    comment: {user: {login, type: 'User'}, body, author_association: 'OWNER'},
  });
  await comment('anyone');
  await comment('isning', '/ocr');
  assert.equal(dispatches.length, 2);
  await comment('isning');
  assert.equal(dispatches.length, 3);
  const manualOpened = openEnvelope(dispatches[2].body.inputs.envelope, deriveEnvelopeKey(pkcs8CrLfPem));
  assert.equal(manualOpened.manual, true);
  assert.equal(manualOpened.instruction, 'focus on auth');

  const label = (name, login, delivery = 'label-delivery-1') => handle('github', 'pull_request', {
    action: 'labeled',
    repository,
    label: {name},
    sender: {type: 'User', login},
    pull_request: {...pr, number: 8, state: 'open'},
  }, delivery);
  await label('tsuki-assigned', 'isning');
  await label('tsuki-review', 'reader');
  assert.equal(dispatches.length, 3);
  await label('tsuki-review', 'isning');
  assert.equal(dispatches.length, 4);

  // If workflow_dispatch fails after Check Run creation, Check Run closes as failure.
  failNextDispatch = true;
  await assert.rejects(() => label('tsuki-review', 'isning', 'label-delivery-fail'));
  assert.equal(checkPatches.length, 1);
  assert.equal(checkPatches[0].conclusion, 'failure');

  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  const body = Buffer.from('{"action":"opened"}');
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.ok(verifySignature(secret, body, sig));
  assert.ok(!verifySignature(secret, Buffer.from('{}'), sig));
});
