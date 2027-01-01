// Tsuki Review webhook receiver & GitHub Actions dispatcher.
//
// GitHub App webhook -> HMAC-SHA256 verify -> optional in-progress GitHub Check
// Run on target PR -> AES-256-GCM encrypted `workflow_dispatch` envelope to the
// central public GitHub Actions runner repository (`isning/tsuki-review`).
//
// Encrypting the dispatch envelope with a key derived from the GitHub App's
// private key ensures public Actions logs never expose private repository names,
// PR metadata, commit SHAs, or review instructions in workflow inputs/env.
//
// Node 24 stdlib only. Zero Kubernetes API access required.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEFAULT_COMMANDS = ['/tsuki-review'];
const DEFAULT_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const DISPATCH_INFO = Buffer.from('tsuki-review-dispatch-v1', 'utf8');
const DEDUPE_TTL_MS = 90_000;

let cachedPrivateKey;
let cachedEnvelopeKey;
let cachedApp;

const recentDispatches = new Map();

const config = () => {
  const app = loadApp();
  return {
    appId: app.appId,
    webhookSecret: app.webhookSecret,
    privateKeyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH || '/secrets/private-key.pem',
    runnerRepo: process.env.TSUKI_RUNNER_REPO || 'isning/tsuki-review',
    runnerWorkflow: process.env.TSUKI_RUNNER_WORKFLOW || 'review.yml',
    runnerRef: process.env.TSUKI_RUNNER_REF || 'main',
    checkName: process.env.OCR_CHECK_NAME || 'Tsuki Review',
    checkpoint: (process.env.OCR_CHECKPOINT || 'true') === 'true',
    commands: (process.env.OCR_COMMANDS || DEFAULT_COMMANDS.join(','))
      .split(',').map((s) => s.trim()).filter(Boolean),
    allowedAssociations: (process.env.OCR_ALLOWED_ASSOCIATIONS || DEFAULT_ASSOCIATIONS.join(','))
      .split(',').map((s) => s.trim()).filter(Boolean),
    gh: process.env.GITHUB_API_URL || 'https://api.github.com',
    providers: (process.env.OCR_PROVIDERS || 'github')
      .split(',').map((s) => s.trim()).filter(Boolean),
  };
};

export function parseGithubApp(toml) {
  const appId = (toml.match(/^app_id\s*=\s*"?([0-9]+)"?/m) || [])[1];
  const section = String(toml).split(/^\[/m).find((part) => part.startsWith('github]'));
  const webhookSecret = section
    ? (section.match(/^webhook_secret\s*=\s*"?([^"\n]+)"?/m) || [])[1]
    : undefined;
  return { appId, webhookSecret };
}

const loadApp = () => {
  if (cachedApp) return cachedApp;
  if (process.env.GITHUB_APP_ID && process.env.GITHUB_WEBHOOK_SECRET) {
    cachedApp = {
      appId: process.env.GITHUB_APP_ID,
      webhookSecret: process.env.GITHUB_WEBHOOK_SECRET,
    };
    return cachedApp;
  }
  try {
    const toml = fs.readFileSync(
      process.env.GITHUB_APP_SECRETS_PATH || '/secrets/.secrets.toml',
      'utf8',
    );
    cachedApp = parseGithubApp(toml);
  } catch {
    cachedApp = {};
  }
  return cachedApp;
};

const log = (...args) => console.error(new Date().toISOString(), ...args);

const b64url = (input) => Buffer.from(input).toString('base64url');

const getPrivateKey = () => {
  if (!cachedPrivateKey) cachedPrivateKey = fs.readFileSync(config().privateKeyPath, 'utf8');
  return cachedPrivateKey;
};

export function deriveEnvelopeKey(privateKeyPem) {
  const canonicalDer = crypto.createPrivateKey(privateKeyPem)
    .export({ type: 'pkcs8', format: 'der' });
  return Buffer.from(crypto.hkdfSync('sha256', canonicalDer, Buffer.alloc(0), DISPATCH_INFO, 32));
}

const getEnvelopeKey = () => {
  if (!cachedEnvelopeKey) cachedEnvelopeKey = deriveEnvelopeKey(getPrivateKey());
  return cachedEnvelopeKey;
};

export function sealEnvelope(payload, key = getEnvelopeKey()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(DISPATCH_INFO);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${encrypted.toString('base64url')}.${tag.toString('base64url')}`;
}

export function openEnvelope(envelope, key) {
  const parts = String(envelope || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Invalid envelope format');
  const iv = Buffer.from(parts[1], 'base64url');
  const ciphertext = Buffer.from(parts[2], 'base64url');
  const tag = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid envelope parameters');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(DISPATCH_INFO);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

export const resetSecrets = () => {
  cachedPrivateKey = undefined;
  cachedEnvelopeKey = undefined;
  cachedApp = undefined;
  recentDispatches.clear();
};

export function verifySignature(secret, body, header) {
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  return typeof header === 'string'
    && header.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}

export function parseCommand(body, commands = DEFAULT_COMMANDS) {
  const text = String(body || '').trim();
  const command = commands.find(
    (c) => text === c || text.startsWith(`${c} `) || text.startsWith(`${c}\n`),
  );
  if (command) return { command, instruction: text.slice(command.length).trim() };
  return null;
}

const appJwt = (appId) => {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(getPrivateKey(), 'base64url')}`;
};

const isTransientFetchError = (err) => {
  const code = err?.cause?.code || err?.code || '';
  if (['UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(code)) {
    return true;
  }
  return err?.name === 'TypeError' && /fetch failed/i.test(String(err?.message || ''));
};

const gh = async (base, path, token, opts = {}) => {
  const maxAttempts = 2;
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${base}${path}`, {
        ...opts,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(opts.headers || {}),
        },
      });
      if (!res.ok) {
        throw new Error(`GitHub ${opts.method || 'GET'} ${path} -> ${res.status} ${await res.text()}`);
      }
      return res.status === 204 ? null : res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isTransientFetchError(err)) {
        await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
};

export async function installationToken(repo, cfg = config()) {
  if (!/^isning\/[a-z0-9_.-]+$/i.test(repo)) throw new Error('Unexpected repository');
  const jwt = appJwt(cfg.appId);
  const installation = await gh(cfg.gh, `/repos/${repo}/installation`, jwt);
  const result = await gh(cfg.gh, `/app/installations/${installation.id}/access_tokens`, jwt, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repositories: [repo.split('/')[1]] }),
  });
  return result.token;
}

const metrics = {
  webhooks: new Map(),
  dispatched: 0,
  dispatchErrors: 0,
  ignored: 0,
};

export const resetMetrics = () => {
  metrics.webhooks.clear();
  metrics.dispatched = 0;
  metrics.dispatchErrors = 0;
  metrics.ignored = 0;
};

const inc = (map, key, by = 1) => map.set(key, (map.get(key) || 0) + by);

export function renderMetrics() {
  const lines = [
    '# HELP ocr_webhooks_total Webhook deliveries by provider, event and action.',
    '# TYPE ocr_webhooks_total counter',
  ];
  for (const [key, value] of metrics.webhooks) {
    const [provider, event, action] = key.split('|');
    lines.push(`ocr_webhooks_total{provider="${provider}",event="${event}",action="${action}"} ${value}`);
  }
  lines.push('# HELP ocr_dispatches_total Review workflow dispatches sent.');
  lines.push('# TYPE ocr_dispatches_total counter');
  lines.push(`ocr_dispatches_total ${metrics.dispatched}`);
  lines.push('# HELP ocr_dispatch_errors_total Review workflow dispatch failures.');
  lines.push('# TYPE ocr_dispatch_errors_total counter');
  lines.push(`ocr_dispatch_errors_total ${metrics.dispatchErrors}`);
  lines.push('# HELP ocr_commands_ignored_total Commands ignored (untrusted/duplicate).');
  lines.push('# TYPE ocr_commands_ignored_total counter');
  lines.push(`ocr_commands_ignored_total ${metrics.ignored}`);
  return `${lines.join('\n')}\n`;
}

export const CHECKPOINT_RE = /<!--\s*ocr-checkpoint:\s*([0-9a-f]{7,40})\s+base=([0-9a-f]{7,40})\s*-->/i;

export function parseCheckpoint(body) {
  const match = CHECKPOINT_RE.exec(String(body || ''));
  return match ? { head: match[1], base: match[2] } : null;
}

export async function lastCheckpoint(cfg, token, repo, pr) {
  try {
    let latest = null;
    for (let page = 1; ; page++) {
      const reviews = await gh(cfg.gh, `/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`, token);
      for (const review of reviews) {
        if (review.user?.login === 'tsukiassistant[bot]' && review.body?.startsWith('<!-- ocr-summary -->')) {
          latest = review;
        }
      }
      if (reviews.length < 100) return parseCheckpoint(latest?.body);
    }
  } catch (err) {
    log('checkpoint lookup failed', String(err));
    return null;
  }
}

export async function createCheckRun({ cfg = config(), token, repo, head, externalId, now = Date.now() }) {
  if (!token || !repo || !head) return null;
  try {
    const run = await gh(cfg.gh, `/repos/${repo}/check-runs`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: cfg.checkName,
        head_sha: head,
        external_id: externalId,
        status: 'in_progress',
        started_at: new Date(now).toISOString(),
        output: {
          title: 'Queued on GitHub Actions',
          summary: `Tsuki Review has been dispatched to GitHub Actions for \`${String(head).slice(0, 7)}\`.`,
        },
      }),
    });
    return run?.id ? String(run.id) : null;
  } catch (err) {
    log('check-run skipped', String(err));
    return null;
  }
}

async function closeCheckRun({ cfg, token, repo, checkRunId, conclusion = 'failure', title, summary }) {
  if (!token || !repo || !checkRunId) return;
  try {
    await gh(cfg.gh, `/repos/${repo}/check-runs/${checkRunId}`, token, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'completed',
        completed_at: new Date().toISOString(),
        conclusion,
        output: {
          title: String(title || cfg.checkName).slice(0, 255),
          summary: String(summary || '').slice(0, 65000),
        },
      }),
    });
  } catch (err) {
    log('check-run close failed', String(err));
  }
}

const sweepDedupe = (now) => {
  for (const [key, expires] of recentDispatches) {
    if (expires <= now) recentDispatches.delete(key);
  }
};

const isInFlight = (key, now = Date.now()) => {
  sweepDedupe(now);
  return (recentDispatches.get(key) || 0) > now;
};

async function dispatchReview({
  repo, pr, base, head, targetToken, isPrivate = false,
  manual = false, delivery = '', instruction, checkpoint, cfg = config(), now = Date.now(),
}) {
  const dedupeKey = delivery
    ? `delivery:${delivery}`
    : (manual ? '' : `auto:${repo}#${pr}@${head}`);
  if (dedupeKey && isInFlight(dedupeKey, now)) {
    metrics.ignored += 1;
    log('duplicate dispatch skipped', dedupeKey);
    return;
  }
  if (!manual && !delivery && isInFlight(`auto:${repo}#${pr}@${head}`, now)) {
    metrics.ignored += 1;
    return;
  }

  const dispatchId = crypto.randomUUID();
  const checkRunId = await createCheckRun({
    cfg,
    token: targetToken,
    repo,
    head,
    externalId: dispatchId,
    now,
  });

  const envelope = sealEnvelope({
    v: 1,
    iat: Math.floor(now / 1000),
    id: dispatchId,
    repo,
    pr: Number(pr),
    base,
    head,
    isPrivate: Boolean(isPrivate),
    manual: Boolean(manual),
    instruction: instruction ? String(instruction).slice(0, 1000) : undefined,
    checkpoint: checkpoint || undefined,
    checkRunId: checkRunId || undefined,
  });

  try {
    const runnerToken = repo.toLowerCase() === cfg.runnerRepo.toLowerCase()
      ? targetToken
      : await installationToken(cfg.runnerRepo, cfg);
    await gh(
      cfg.gh,
      `/repos/${cfg.runnerRepo}/actions/workflows/${encodeURIComponent(cfg.runnerWorkflow)}/dispatches`,
      runnerToken,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref: cfg.runnerRef,
          inputs: { envelope },
        }),
      },
    );
    recentDispatches.set(`auto:${repo}#${pr}@${head}`, now + DEDUPE_TTL_MS);
    if (dedupeKey) recentDispatches.set(dedupeKey, now + DEDUPE_TTL_MS);
    metrics.dispatched += 1;
    log('dispatched review', isPrivate ? '[private]' : `${repo}#${pr}`, `dispatch=${dispatchId}`, checkRunId ? `check=${checkRunId}` : '');
  } catch (err) {
    metrics.dispatchErrors += 1;
    await closeCheckRun({
      cfg,
      token: targetToken,
      repo,
      checkRunId,
      conclusion: 'failure',
      title: 'Failed to dispatch GitHub Actions review workflow',
      summary: String(err),
    });
    throw err;
  }
}

export async function handle(provider, event, payload, delivery = '') {
  const cfg = config();
  const repo = payload.repository?.full_name;
  if (provider !== 'github' || !/^isning\/[a-z0-9_.-]+$/i.test(repo)) return;
  const isPrivate = Boolean(payload.repository?.private);

  if (event === 'pull_request' && payload.action === 'labeled') {
    const pr = payload.pull_request;
    const sender = payload.sender;
    if (payload.label?.name !== 'tsuki-review' || pr?.state !== 'open'
        || !pr.number || !delivery || sender?.type !== 'User' || !sender.login) return;
    const targetToken = await installationToken(repo, cfg);
    if (sender.login.toLowerCase() !== 'isning') {
      const access = await gh(cfg.gh, `/repos/${repo}/collaborators/${encodeURIComponent(sender.login)}/permission`, targetToken);
      if (!['admin', 'write', 'maintain'].includes(access.permission)) return;
    }
    await dispatchReview({
      repo,
      pr: pr.number,
      base: pr.base.ref,
      head: pr.head.sha,
      targetToken,
      isPrivate,
      manual: true,
      delivery,
      cfg,
    });
    return;
  }

  if (event === 'pull_request') {
    const actions = ['opened', 'synchronize', 'reopened', 'ready_for_review'];
    if (!actions.includes(payload.action)) return;
    if (payload.pull_request?.draft) return;
    if (payload.pull_request?.head?.repo?.full_name !== repo
        || payload.pull_request?.user?.type !== 'User') return;
    const pr = payload.number ?? payload.pull_request?.number;
    if (!pr) return;
    const targetToken = await installationToken(repo, cfg);
    const checkpoint = cfg.checkpoint
      ? await lastCheckpoint(cfg, targetToken, repo, pr)
      : null;
    await dispatchReview({
      repo,
      pr,
      base: payload.pull_request?.base?.ref,
      head: payload.pull_request?.head?.sha,
      targetToken,
      isPrivate,
      checkpoint,
      cfg,
    });
    return;
  }

  if (event === 'issue_comment') {
    if (payload.action !== 'created' || !payload.issue?.pull_request) return;
    const login = payload.comment?.user?.login || '';
    if (login.toLowerCase() !== 'isning' || payload.issue?.state !== 'open'
        || !/^\/tsuki-review(?:\s|$)/.test(payload.comment?.body?.trim() || '')) return;
    if (payload.comment?.user?.type === 'Bot' || /\[bot\]$/i.test(login)) return;
    if (cfg.allowedAssociations.length > 0
      && !cfg.allowedAssociations.includes(payload.comment?.author_association || '')) {
      metrics.ignored += 1;
      log('ignoring command from untrusted association', payload.comment?.author_association);
      return;
    }
    const parsed = parseCommand(payload.comment?.body, cfg.commands);
    if (!parsed) return;
    const number = payload.issue?.number;
    if (!number) return;
    const targetToken = await installationToken(repo, cfg);
    const pr = await gh(cfg.gh, `/repos/${repo}/pulls/${number}`, targetToken);
    if (isInFlight(`auto:${repo}#${number}@${pr.head.sha}`)) {
      metrics.ignored += 1;
      log('review already dispatched for', isPrivate ? '[private]' : `${repo}#${number}`);
      return;
    }
    await dispatchReview({
      repo,
      pr: number,
      base: pr.base.ref,
      head: pr.head.sha,
      targetToken,
      isPrivate,
      manual: true,
      instruction: parsed.instruction || undefined,
      cfg,
    });
  }
}

export function createServer() {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(renderMetrics());
      return;
    }
    if (req.method !== 'POST' || req.url !== '/webhook') {
      res.writeHead(404);
      res.end();
      return;
    }

    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const cfg = config();
      if (!cfg.providers.includes('github')) {
        res.writeHead(404);
        res.end('provider disabled');
        return;
      }
      if (!verifySignature(cfg.webhookSecret, body, req.headers['x-hub-signature-256'])) {
        res.writeHead(401);
        res.end('bad signature');
        return;
      }
      res.writeHead(202);
      res.end('accepted');

      try {
        const event = String(req.headers['x-github-event'] || 'unknown');
        const payload = JSON.parse(body.toString('utf8'));
        inc(metrics.webhooks, `github|${event}|${payload.action || '-'}`);
        handle('github', event, payload, req.headers['x-github-delivery'])
          .catch((err) => log('handler error', String(err)));
      } catch (err) {
        log('bad payload', String(err));
      }
    });
  });
}

export function main() {
  const cfg = config();
  const required = {
    GITHUB_APP_ID: cfg.appId,
    GITHUB_WEBHOOK_SECRET: cfg.webhookSecret,
    TSUKI_RUNNER_REPO: cfg.runnerRepo,
    TSUKI_RUNNER_WORKFLOW: cfg.runnerWorkflow,
  };
  for (const [key, value] of Object.entries(required)) {
    if (!value) {
      console.error(`fatal: missing ${key}`);
      process.exit(1);
    }
  }
  const port = Number(process.env.PORT || 8080);
  createServer().listen(port, () => log(`listening on :${port}`));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
