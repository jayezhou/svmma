// 本地 H3 契约的假服务端（可被 bundle 直接引入，也可单独跑）。
// 按 SGLang /v1/videos 的 schema 校验并出片：schema 漂移必须在这里炸，而不是等上真卡。
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FIXTURE = resolve(HERE, 'fixture.mp4');

function json(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

const bad = (res, code, message) => json(res, code, { error: { message, type: 'bad_request_error', http_code: String(code) } });

export function validateRequest(body) {
  if (!body || typeof body !== 'object') return 'body must be JSON object';
  if (!body.model) return 'model is required';
  if (typeof body.prompt !== 'string' || body.prompt.trim() === '') return 'prompt is required';
  if (body.prompt.length > 7000) return `prompt too long: ${body.prompt.length} > 7000`;

  const seconds = body.seconds ?? body.target?.duration_seconds;
  if (typeof seconds !== 'number' || seconds < 4 || seconds > 15) return `duration_seconds must be within [4, 15], got ${seconds}`;

  const task = body.task;
  if (!['t2va', 'fl2va', 'ref2va'].includes(task)) return `unknown task ${JSON.stringify(task)}`;

  const conditions = body.conditions ?? [];
  const keyframes = conditions.filter((c) => c.role === 'keyframe');
  const refs = conditions.filter((c) => c.role === 'reference');

  if (task === 't2va' && conditions.length > 0) return 'task t2va does not allow conditions';
  if (task === 'fl2va') {
    if (keyframes.length === 0) return 'fl2va requires one or two keyframe conditions';
    const indices = keyframes.map((c) => c.frame_index);
    const ok = [JSON.stringify([0]), JSON.stringify([-1]), JSON.stringify([0, -1])].includes(JSON.stringify(indices));
    if (!ok) return `conditions for task fl2va must include ordered keyframe entries with frame_index [0], [-1] or [0,-1], got ${JSON.stringify(indices)}`;
    if (refs.length > 0) return 'fl2va does not allow reference conditions; use ref2va';
  }
  if (task === 'ref2va' && refs.length === 0) {
    return "ref2va keyframes require at least one reference condition; use task 'fl2va' for keyframe-only generation";
  }

  const count = (type) => refs.filter((c) => c.type === type).length;
  if (count('image') > 9) return 'reference images exceed 9';
  if (count('video') > 3) return 'reference videos exceed 3';
  if (count('audio') > 3) return 'reference audio exceeds 3';
  if (refs.length > 12) return 'reference files exceed 12';

  const ratio = body.target?.aspect_ratio;
  if (ratio && !['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'auto'].includes(ratio)) return `bad aspect_ratio ${ratio}`;
  if (body.target?.short_edge !== undefined && body.target.short_edge !== 768) return `short_edge must be 768, got ${body.target.short_edge}`;
  return null;
}

export function startMockServer({
  port = 30010,
  latencyMs = 4000,
  failRate = 0,
  warmupMs = 0,
  fixture = DEFAULT_FIXTURE,
  host = '127.0.0.1',
} = {}) {
  const startedAt = Date.now();
  const jobs = new Map();

  const ticker = setInterval(() => {
    const now = Date.now();
    for (const job of jobs.values()) {
      if (job.status === 'pending' && now - job.createdAt > 500) job.status = 'running';
      if (job.status === 'running' && now - job.createdAt > latencyMs) {
        job.status = Math.random() < failRate ? 'failed' : 'completed';
        job.error = job.status === 'failed' ? { message: 'mock generation failure (injected)' } : null;
      }
    }
  }, 200);
  ticker.unref?.();

  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');

    if (pathname === '/health') {
      return Date.now() - startedAt < warmupMs ? json(res, 503, { status: 'warming' }) : json(res, 200, { status: 'ok' });
    }
    if (pathname === '/liveness') return json(res, 200, { status: 'ok' });

    if (req.method === 'POST' && pathname === '/v1/videos') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return bad(res, 400, 'invalid JSON body');
      }
      const problem = validateRequest(body);
      if (problem) return bad(res, 400, problem);
      const id = randomUUID();
      jobs.set(id, { id, createdAt: Date.now(), status: 'pending', body });
      return json(res, 200, { id, status: 'pending', task: body.task ?? null });
    }

    const one = /^\/v1\/videos\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && one) {
      const job = jobs.get(one[1]);
      if (!job) return bad(res, 404, `video ${one[1]} not found`);
      return json(res, 200, { id: job.id, status: job.status, error: job.error ?? undefined });
    }

    const content = /^\/v1\/videos\/([^/]+)\/content$/.exec(pathname);
    if (req.method === 'GET' && content) {
      const job = jobs.get(content[1]);
      if (!job) return bad(res, 404, `video ${content[1]} not found`);
      if (job.status !== 'completed') return bad(res, 409, `video ${content[1]} is ${job.status}`);
      if (!existsSync(fixture)) return bad(res, 404, `mock fixture missing: ${fixture}`);
      const bytes = readFileSync(fixture);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length });
      return res.end(bytes);
    }

    return bad(res, 404, `no route ${req.method} ${pathname}`);
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      resolvePromise({
        url: `http://${host}:${port}`,
        jobs,
        close: () => new Promise((done) => {
          clearInterval(ticker);
          server.close(() => done());
          server.closeAllConnections?.();
        }),
      });
    });
  });
}
