// H3 传输层：provider = local（SGLang / vLLM-Omni 自建）| cloud（MiniMax 平台）。
// 两边的 schema 不同，翻译在 request.mjs；这里只管 HTTP 与取片。
import { parseTask, toCloudRequest, toLocalRequest } from './request.mjs';

export const provider = () => (process.env.H3_PROVIDER ?? 'cloud').toLowerCase();

function baseUrl() {
  if (provider() === 'local') return (process.env.H3_LOCAL_BASE_URL ?? 'http://127.0.0.1:30010').replace(/\/$/, '');
  return (process.env.MINIMAX_BASE_URL ?? 'https://api.minimax.io').replace(/\/$/, '');
}

function paths() {
  if (provider() === 'local') {
    const create = process.env.H3_LOCAL_CREATE ?? '/v1/videos';
    return {
      create,
      query: (id) => (process.env.H3_LOCAL_QUERY ?? '/v1/videos/{id}').replace('{id}', encodeURIComponent(id)),
      content: (id) => (process.env.H3_LOCAL_CONTENT ?? '/v1/videos/{id}/content').replace('{id}', encodeURIComponent(id)),
      health: process.env.H3_LOCAL_HEALTH ?? '/health',
    };
  }
  return {
    create: '/v2/video_generation',
    query: (id) => `/v2/query/video_generation/${encodeURIComponent(id)}`,
    content: null,
    health: null,
  };
}

function authHeaders() {
  const key = process.env.MINIMAX_API_KEY;
  if (provider() === 'cloud' && !key) throw new Error('缺少 MINIMAX_API_KEY；本地部署请设 H3_PROVIDER=local');
  return key ? { Authorization: `Bearer ${key}` } : {};
}

async function call(path, init = {}) {
  const res = await fetch(`${baseUrl()}${path}`, {
    ...init,
    headers: { ...authHeaders(), 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 500);
    try {
      const parsed = JSON.parse(text);
      detail = parsed.error?.message ?? parsed.message ?? parsed.detail ?? detail;
    } catch { /* 非 JSON 保留原文 */ }
    throw new Error(`HTTP ${res.status} ${path}: ${detail}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`响应不是 JSON：${text.slice(0, 300)}`);
  }
}

/** 服务就绪探测：本地 /health 在模型 warmup 前返回 503，别在这之前发任务。 */
export async function waitHealthy({ timeoutMs = 600_000, intervalMs = 10_000 } = {}) {
  if (provider() !== 'local') return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl()}${paths().health}`);
      if (res.ok) return true;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`${timeoutMs / 1000}s 内 /health 未就绪`);
}

export async function createTask(shot) {
  const body = provider() === 'local' ? toLocalRequest(shot) : toCloudRequest(shot);
  const json = await call(paths().create, { method: 'POST', body: JSON.stringify(body) });
  const id = json.id ?? json.task_id ?? json.task?.id ?? json.data?.task_id;
  if (!id) throw new Error(`未返回任务 id：${JSON.stringify(json).slice(0, 300)}`);
  return { id: String(id), body };
}

export async function queryTask(taskId) {
  return parseTask(provider(), await call(paths().query(taskId)));
}

/** 云端从 content.url 下载；本地从 /content 端点直接取 MP4 字节。 */
export async function downloadTask(taskId, url, dest) {
  const source = url ?? `${baseUrl()}${paths().content(taskId)}`;
  const res = await fetch(source, { headers: authHeaders() });
  if (!res.ok) throw new Error(`取片失败 HTTP ${res.status} ${source}`);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(dest, Buffer.from(await res.arrayBuffer()));
  return dest;
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime', wav: 'audio/wav', mp3: 'audio/mpeg' };

/**
 * 素材引用：
 * - 本地：服务端可达的路径 / file:// / http(s) URL；没有上传接口，直接给路径最省事。
 * - 云端：上传换 file_id，用 mm_file:// 引用。
 */
export async function resolveAsset(path) {
  if (provider() === 'local') {
    const base = process.env.H3_LOCAL_ASSET_BASE;
    if (base) return `${base.replace(/\/$/, '')}/${encodeURIComponent(path.split(/[\\/]/).pop())}`;
    if (/^(https?:|file:|data:)/.test(path)) return path;
    return `file://${path.replace(/\\/g, '/')}`;
  }
  const { readFile } = await import('node:fs/promises');
  const { basename } = await import('node:path');
  const bytes = await readFile(path);
  const ext = String(path).split('.').pop().toLowerCase();
  const form = new FormData();
  form.append('purpose', 'video_generation_input');
  form.append('file', new Blob([bytes], { type: MIME[ext] ?? 'application/octet-stream' }), basename(path));
  const res = await fetch(`${baseUrl()}/v1/files/upload`, { method: 'POST', headers: authHeaders(), body: form });
  const json = JSON.parse(await res.text());
  const code = json.base_resp?.status_code;
  if (!res.ok || (code !== undefined && code !== 0)) {
    throw new Error(`上传失败 HTTP ${res.status}: ${json.base_resp?.status_msg ?? JSON.stringify(json).slice(0, 300)}`);
  }
  return `mm_file://${json.file.file_id}`;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 图像：始终走 MiniMax 官方（H3-Image），与 H3 视频的 provider 无关 ──
export const imageBaseUrl = () => (process.env.MINIMAX_IMAGE_BASE_URL ?? process.env.MINIMAX_BASE_URL ?? 'https://api.minimaxi.com').replace(/\/$/, '');

async function imageCall(path, body) {
  const key = process.env.MINIMAX_API_KEY;
  if (!key) throw new Error('缺少 MINIMAX_API_KEY：图像与 LLM 走官方 API，需要这把 key');
  const res = await fetch(`${imageBaseUrl()}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 400);
    try {
      const parsed = JSON.parse(text);
      detail = parsed.error?.message ?? parsed.base_resp?.status_msg ?? detail;
    } catch { /* 保留原文 */ }
    throw new Error(`HTTP ${res.status} ${path}: ${detail}`);
  }
  return JSON.parse(text);
}

/**
 * 文生图 / 图生图（带参考图）。返回下载到本地的文件路径列表。
 * 注意：图像接口是同步的，且**不幂等**——重试会重复计费，所以这里不做自动重试。
 */
export async function generateImage({ prompt, outDir, prefix = 'keyframe', aspectRatio = '9:16', area = '2K', size, n = 1, references = [] }) {
  const edit = references.length > 0;
  const body = edit
    ? { model: process.env.MINIMAX_IMAGE_MODEL ?? 'MiniMax-H3-Image', prompt, images: references.map((url) => ({ image_url: url })), size: size ?? 'auto', n, response_format: 'url' }
    : { model: process.env.MINIMAX_IMAGE_MODEL ?? 'MiniMax-H3-Image', prompt, aspect_ratio: aspectRatio, area, n, response_format: 'url', ...(size ? { size } : {}) };

  const json = await imageCall(edit ? '/v1/images/edits' : '/v1/images/generations', body);
  const items = json.data ?? [];

  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await mkdir(outDir, { recursive: true });

  const files = [];
  for (const [index, item] of items.entries()) {
    if (!item.url) continue;
    const res = await fetch(item.url);
    if (!res.ok) throw new Error(`图片下载失败 HTTP ${res.status}`);
    const ext = item.url.split('?')[0].split('.').pop().slice(0, 4) || 'jpg';
    const file = join(outDir, `${prefix}-${index + 1}.${ext}`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
    files.push({ file, size: item.size, revisedPrompt: item.revised_prompt, url: item.url });
  }
  return { files, failures: items.filter((i) => i.error).map((i) => i.error), raw: json };
}

