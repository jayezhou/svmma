#!/usr/bin/env node
// h3ctl — H3 的确定性传输层。Agent 说"渲染哪一镜"，这里负责排队、轮询、取片、记账。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTask, downloadTask, generateImage, provider, queryTask, resolveAsset, sleep, waitHealthy } from '../lib/api.mjs';
import { concat, contactSheet, lastFrame, probe, stats, storyboard } from '../lib/ffmpeg.mjs';
import { appendEntry, findSuccess, readLedger, totalGpuSeconds, totalSpent } from '../lib/ledger.mjs';
import { estimateCost, REGEN_2K_PER_SEC } from '../lib/pricing.mjs';
import { buildShot, blockedGates, DEFAULT_TIERS, gatesOf, GATE_ORDER, loadProject, readJson, requiredGates, saveProject, saveShots, sha256, tierConfig, unbackedGates } from '../lib/project.mjs';
import { framesFor, snappedSeconds, toCloudRequest, toLocalRequest } from '../lib/request.mjs';
import { computeNext } from '../lib/next.mjs';

const POLL_MS = Number(process.env.H3_POLL_MS ?? 10_000);
const TIMEOUT_MS = Number(process.env.H3_TIMEOUT_MS ?? 20 * 60_000);
// 本地单卡：预算单位是 GPU 时间。16s/秒 是初值，按实测改。
const WALL_PER_SEC = Number(process.env.H3_WALL_SEC_PER_SEC ?? 16);
const isLocal = () => provider() === 'local';

// .env 查找：先 cwd（项目根），再沿 CLI 所在目录往上走三层（bundle/bin → bundle → 仓库根）。
// bundle 装到别的机器后，仓库根可能不存在，所以每一层都容忍缺失。
function loadDotEnv() {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [resolve(process.cwd(), '.env')];
  let dir = here;
  for (let i = 0; i < 3; i += 1) {
    candidates.push(resolve(dir, '.env'));
    dir = resolve(dir, '..');
  }

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || process.env[m[1]]) continue;
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}
loadDotEnv();

function parseArgs(argv) {
  const command = argv[0];
  const opts = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) opts[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { opts[arg.slice(2)] = argv[i + 1]; i += 1; }
    else opts[arg.slice(2)] = true;
  }
  return { command, opts };
}

const needProject = (opts) => {
  if (!opts.project) throw new Error('缺少 --project <项目目录>');
  return resolve(String(opts.project));
};

/** 打印用：项目目录内的相对路径，避免满屏绝对路径。 */
const rel = (dir, abs) => relative(dir, abs).replace(/\\/g, '/');

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function waitForTask(taskId, onStatus) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last = '';
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    let task;
    try {
      task = await queryTask(taskId);
    } catch (err) {
      if (/HTTP 5\d\d|fetch failed|ECONN|ETIMEDOUT|socket/i.test(String(err.message))) continue;
      throw err;
    }
    if (task.status && task.status !== last) { last = task.status; onStatus?.(task.status); }
    if (['succeeded', 'failed', 'cancelled'].includes(task.status)) return task;
  }
  throw new Error(`等待超时（${Math.round(TIMEOUT_MS / 60000)} 分钟）：${taskId}`);
}

function estimateOf(shot) {
  return isLocal()
    ? { usd: 0, gpuSeconds: Math.round(shot.duration * WALL_PER_SEC) }
    : { usd: estimateCost({ ...shot, duration: Math.round(shot.duration) }).usd, gpuSeconds: 0 };
}

// 预算单位跟 provider 走，但以 project.json 的声明为准：
// 本地读 cap_gpu_minutes，云端读 cap_usd；声明与 provider 不匹配时明确告警，而不是静默按 0 处理。
function budgetOf(project, ledger) {
  const hasGpu = project.budget?.cap_gpu_minutes !== undefined;
  const hasUsd = project.budget?.cap_usd !== undefined;

  if (isLocal()) {
    if (!hasGpu && hasUsd) console.warn('警告：本地 provider 但项目只声明了 cap_usd，美元上限不会拦住 GPU 消耗');
    return {
      unit: 'gpu 分钟',
      cap: hasGpu ? Number(project.budget.cap_gpu_minutes) : Infinity,
      used: Number((totalGpuSeconds(ledger) / 60).toFixed(2)),
    };
  }

  if (!hasUsd && hasGpu) console.warn('警告：云端 provider 但项目只声明了 cap_gpu_minutes，本次渲染没有美元上限');
  return { unit: 'USD', cap: hasUsd ? Number(project.budget.cap_usd) : Infinity, used: totalSpent(ledger) };
}

function collectPending({ dir, project, shots }, { tier, only, maxTakes }) {
  const ledger = readLedger(dir);
  const pending = [];
  for (const shot of shots) {
    if (!shot.shot_id) throw new Error('shots.json 每项必须有 shot_id');
    if (only && !only.includes(shot.shot_id)) continue;
    if (shot.selected != null) continue;
    const takes = shot.takes ?? [];
    if (takes.filter((t) => t.status === 'succeeded').length >= maxTakes) continue;
    const canonical = buildShot(shot, project, tier, { provider: provider() });
    const sha = sha256(canonical);
    if (findSuccess(ledger, sha)) continue;
    pending.push({ shot, canonical, sha, take: takes.length + 1, est: estimateOf(canonical) });
  }
  return { pending, budget: budgetOf(project, ledger) };
}

const fmtEst = (est) => (isLocal() ? `${est.gpuSeconds}s GPU` : `$${est.usd}`);

function printPlan(rows) {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`${pad('shot', 10)}${pad('take', 6)}${pad('frames', 16)}${pad('ratio', 8)}${pad('s', 5)}${isLocal() ? 'GPU' : 'USD'}`);
  for (const r of rows) {
    const frames = framesFor(r.canonical.duration);
    console.log(
      `${pad(r.shot.shot_id, 10)}${pad(r.take, 6)}${pad(`${frames} / ${snappedSeconds(r.canonical.duration)}s`, 16)}` +
        `${pad(r.canonical.aspectRatio, 8)}${pad(r.canonical.duration, 5)}${fmtEst(r.est)}`,
    );
  }
}

async function cmdRender(opts) {
  const dir = needProject(opts);
  const tier = String(opts.tier ?? 'explore');
  const state = loadProject(dir);
  const { project, shots } = state;
  const maxTakes = Number(opts['max-takes'] ?? project.budget?.max_takes_per_shot ?? 2);
  const only = opts.only ? String(opts.only).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const concurrency = Math.max(1, Number(opts.concurrency ?? process.env.H3_CONCURRENCY ?? 1));
  if (isLocal() && concurrency > 1) console.warn('警告：单卡部署，并发按 1 处理');

  tierConfig(project, tier, provider());

  // 第一镜是风格锁定的素材：它自己不需要 style_lock（否则死锁）
  const hasAnyTake = shots.some((s) => (s.takes ?? []).some((x) => x.status === 'succeeded'));
  const isFirstRender = !hasAnyTake;
  if (isFirstRender && tier !== 'explore') console.log('· 这是第一次渲染：产出将作为 style_lock 的依据，因此本次不要求 style_lock');

  // 闸门：不通过就不提交。--ignore-gates 留给人类明确的越权决定。
  const blocked = blockedGates(project, tier, { firstRender: isFirstRender });
  if (blocked.length > 0) {
    if (!opts['ignore-gates']) {
      console.error(`拒绝执行：闸门未通过 → ${blocked.join(', ')}（${tier} 档需要 ${requiredGates(tier, { firstRender: isFirstRender }).join(' + ')}）`);
      const unbacked = unbackedGates(project);
      if (unbacked.length) console.error(`注意：${unbacked.join(', ')} 声明为 approved 但没有审批记录（手改过 project.json？），按未批处理——请用 h3ctl gate 重新批准。`);
      console.error(`审批：h3ctl gate --project ${dir} --name ${blocked[0]} --approve --by human:<名字>`);
      return 2;
    }
    console.warn(`警告：跳过闸门 ${blocked.join(', ')}（--ignore-gates）`);
  }

  const { pending, budget } = collectPending(state, { tier, only, maxTakes });
  if (pending.length === 0) {
    console.log('没有待渲染的镜头（已选定 / 已达 take 上限 / 同请求已成功）。');
    return 0;
  }

  const estGpu = pending.reduce((s, p) => s + p.est.gpuSeconds, 0);
  const estUsd = Number(pending.reduce((s, p) => s + p.est.usd, 0).toFixed(4));
  printPlan(pending);
  console.log(`\n待渲染 ${pending.length} 镜，预估 ${isLocal() ? `${estGpu}s GPU` : `$${estUsd}`}；已用 ${budget.used} / ${budget.cap} ${budget.unit}`);

  const projected = budget.unit === 'gpu 分钟' ? budget.used + estGpu / 60 : budget.used + estUsd;
  if (projected > budget.cap && !opts['allow-over-budget']) {
    console.error(`\n拒绝执行：会超预算（${budget.used} + ${budget.unit === 'gpu 分钟' ? `${(estGpu / 60).toFixed(1)} 分钟` : `$${estUsd}`} > ${budget.cap}）。加 --allow-over-budget 并取得人类同意。`);
    return 2;
  }
  if (opts['dry-run']) {
    console.log('\n--dry-run：不提交。实际请求体预览：');
    for (const p of pending) {
      const body = isLocal() ? toLocalRequest(p.canonical) : toCloudRequest(p.canonical);
      console.log(JSON.stringify(body, null, 2));
    }
    return 0;
  }

  if (isLocal()) await waitHealthy();

  const results = await runPool(pending, isLocal() ? 1 : concurrency, async (item) => {
    const { shot, canonical, sha, take } = item;
    const rel = `renders/${shot.shot_id}/take-${take}.mp4`;
    const base = { shot_id: shot.shot_id, take, tier, payload_sha: sha, model: canonical.model, resolution: canonical.resolution, duration: canonical.duration };
    try {
      const { id: taskId, body } = await createTask(canonical);
      // 存档：把真正发出去的那个 body 原样落盘，之后任何 take 都能逐字节重放
      const payloadRel = `payloads/${shot.shot_id}-take-${take}.json`;
      const payloadAbs = resolve(dir, payloadRel);
      mkdirSync(dirname(payloadAbs), { recursive: true });
      writeFileSync(payloadAbs, `${JSON.stringify({ provider: provider(), base_url: process.env.H3_LOCAL_BASE_URL ?? process.env.MINIMAX_BASE_URL ?? null, task_type: body.task ?? null, seed: body.seed ?? canonical.seed ?? null, steps: body.num_inference_steps ?? canonical.steps ?? null, body }, null, 2)}\n`, 'utf8');
      appendEntry(dir, { ...base, status: 'submitted', task_id: taskId, payload_file: payloadRel });
      console.log(`↑ ${shot.shot_id} #${take} ${taskId}`);
      const started = Date.now();
      const task = await waitForTask(taskId, (s) => console.log(`  ${shot.shot_id} #${take} → ${s}`));
      if (task.status !== 'succeeded') throw new Error(`status=${task.status} ${JSON.stringify(task.error ?? {}).slice(0, 300)}`);
      const abs = resolve(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      await downloadTask(taskId, task.url, abs);
      const gpuSeconds = isLocal() ? Math.round((Date.now() - started) / 1000) : 0;
      appendEntry(dir, { ...base, status: 'succeeded', task_id: taskId, cost_usd: item.est.usd, gpu_seconds: gpuSeconds, file: rel, payload_file: payloadRel });
      shot.takes = [...(shot.takes ?? []), { take, tier, task_id: taskId, file: rel, cost_usd: item.est.usd, gpu_seconds: gpuSeconds, payload_file: payloadRel, status: 'succeeded' }];
      saveShots(dir, shots);
      console.log(`✓ ${shot.shot_id} #${take} → ${rel} (${isLocal() ? `${gpuSeconds}s GPU` : `$${item.est.usd}`})`);
      return { ok: true, shot_id: shot.shot_id, take, file: rel, gpuSeconds };
    } catch (err) {
      appendEntry(dir, { ...base, status: 'failed', error: String(err.message).slice(0, 500) });
      shot.takes = [...(shot.takes ?? []), { take, tier, status: 'failed', error: String(err.message).slice(0, 300) }];
      saveShots(dir, shots);
      console.error(`✗ ${shot.shot_id} #${take}: ${err.message}`);
      return { ok: false, shot_id: shot.shot_id, take, error: String(err.message) };
    }
  });

  const ok = results.filter((r) => r.ok).length;
  const gpuNow = results.reduce((s, r) => s + (r.gpuSeconds ?? 0), 0);
  const usdNow = results.filter((r) => r.ok).reduce((s, r) => s + (pending.find((p) => p.shot.shot_id === r.shot_id)?.est.usd ?? 0), 0);
  const after = readLedger(dir);
  console.log(
    `\n完成 ${ok}/${results.length}，本次 ${isLocal() ? `${gpuNow}s GPU` : `$${Number(usdNow.toFixed(4))}`}；` +
      `累计 ${isLocal() ? `${(totalGpuSeconds(after) / 60).toFixed(1)} 分钟 GPU` : `$${totalSpent(after)}`}`,
  );
  return ok === results.length ? 0 : 1;
}

function cmdStatus(opts) {
  const dir = needProject(opts);
  const { project, shots } = loadProject(dir);
  const ledger = readLedger(dir);
  const pad = (s, n) => String(s).padEnd(n);

  console.log(`${pad('shot', 10)}${pad('ok', 4)}${pad('fail', 5)}${pad('sel', 5)}${pad('dur', 5)}beat`);
  for (const shot of shots) {
    const takes = shot.takes ?? [];
    const ok = takes.filter((t) => t.status === 'succeeded').length;
    const fail = takes.filter((t) => t.status !== 'succeeded').length;
    console.log(`${pad(shot.shot_id, 10)}${pad(ok, 4)}${pad(fail, 5)}${pad(shot.selected ?? '-', 5)}${pad(shot.duration ?? 5, 5)}${shot.beat ?? ''}`);
  }
  const budget = budgetOf(project, ledger);
  const endpoint = provider() === 'local' ? (process.env.H3_LOCAL_BASE_URL ?? 'http://127.0.0.1:30010') : (process.env.MINIMAX_BASE_URL ?? 'https://api.minimax.io');
  console.log(`\nprovider=${provider()}  endpoint=${endpoint}`);
  console.log(`预算 ${budget.used} / ${budget.cap} ${budget.unit}；ledger ${ledger.length} 行`);
  const done = new Set(ledger.filter((e) => e.status === 'succeeded').map((e) => `${e.shot_id}#${e.take}`));
  const inflight = [...new Set(
    ledger.filter((e) => e.status === 'submitted' && e.task_id && !done.has(`${e.shot_id}#${e.take}`)).map((e) => `${e.shot_id}#${e.take}:${e.task_id}`),
  )];
  if (inflight.length) console.log(`在飞：${inflight.join('  ')}`);
  return 0;
}

function cmdCost(opts) {
  const dir = needProject(opts);
  const state = loadProject(dir);
  const { project, shots } = state;
  const out = {};
  for (const tier of Object.keys(project.tiers ?? DEFAULT_TIERS)) {
    let pending;
    try {
      ({ pending } = collectPending(state, { tier, only: null, maxTakes: 99 }));
    } catch (err) {
      out[tier] = { error: err.message };
      continue;
    }
    out[tier] = isLocal()
      ? { count: pending.length, gpuSeconds: pending.reduce((s, p) => s + p.est.gpuSeconds, 0) }
      : { count: pending.length, usd: Number(pending.reduce((s, p) => s + p.est.usd, 0).toFixed(4)) };
  }
  const regenSec = shots.reduce((s, x) => s + (x.selected != null ? Number(x.payload?.duration ?? x.duration ?? 5) : 0), 0);
  out.regen_2k = isLocal()
    ? { supported: false, reason: '开源 H3-Base 不含 Regenerate-2K' }
    : { count: shots.filter((s) => s.selected != null).length, seconds: regenSec, usd: Number((regenSec * REGEN_2K_PER_SEC).toFixed(4)) };
  console.log(JSON.stringify({ provider: provider(), budget: budgetOf(project, readLedger(dir)), estimate: out }, null, 2));
  return 0;
}

async function cmdUpload(opts) {
  if (!opts.file) throw new Error('缺少 --file <本地文件>');
  const abs = resolve(String(opts.file));
  if (!existsSync(abs)) throw new Error(`找不到 ${abs}`);
  console.log(await resolveAsset(abs));
  return 0;
}

async function cmdRegen() {
  if (isLocal()) {
    console.error('本地开源版没有 H3-Regenerate-2K：2K 只能换部署（平台 API）或不做。');
    return 2;
  }
  console.error('云端 regen 暂未接入新的 request 层，先跑 render --tier hero。');
  return 2;
}

function cmdHealth() {
  return waitHealthy({ timeoutMs: 30_000, intervalMs: 3_000 })
    .then(() => { console.log('ready'); return 0; })
    .catch((err) => { console.error(err.message); return 1; });
}

function cmdFrames(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  const targets = [];
  for (const shot of shots) {
    if (opts.shot && shot.shot_id !== opts.shot) continue;
    for (const take of shot.takes ?? []) {
      if (take.status !== 'succeeded') continue;
      if (opts.take && Number(opts.take) !== take.take) continue;
      targets.push({ shot, take });
    }
  }
  if (targets.length === 0) throw new Error('没有成功的 take 可抽帧');

  const outDir = join(dir, 'qa', 'frames');
  mkdirSync(outDir, { recursive: true });
  for (const { shot, take } of targets) {
    const src = resolve(dir, take.file);
    if (!existsSync(src)) throw new Error(`找不到 ${take.file}`);
    const out = join(outDir, `${shot.shot_id}-take-${take.take}.jpg`);
    const sheet = contactSheet(src, out, { frames: Number(opts.frames ?? 6) });
    console.log(`✓ ${rel(dir, out)}  ${sheet.frames} 帧 / ${sheet.cols}×${sheet.rows} / 源 ${sheet.duration.toFixed(2)}s`);
  }
  console.log(`\n质检读这些图：${rel(dir, outDir)}`);
  return 0;
}

/** 选中 take 的末帧 → 下一镜的首帧。连续性靠这个，不靠 prompt 里写"和上一镜一样"。 */
function cmdChain(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  const ordered = shots.filter((s) => s.selected != null);
  if (ordered.length < 2) throw new Error('至少要有 2 个已选定的镜头才能接链');

  const keyDir = join(dir, 'keyframes');
  mkdirSync(keyDir, { recursive: true });
  const pairs = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const next = ordered[(i + 1) % ordered.length];
    if (i === ordered.length - 1 && !opts.loop) break;
    pairs.push([ordered[i], next]);
  }

  let changed = 0;
  for (const [from, to] of pairs) {
    const take = (from.takes ?? []).find((t) => t.take === from.selected && t.status === 'succeeded');
    if (!take) throw new Error(`${from.shot_id} 选定的 take 不是成功状态`);
    const src = resolve(dir, take.file);
    const out = join(keyDir, `${from.shot_id}-last.png`);
    lastFrame(src, out);

    to.payload = to.payload ?? {};
    to.payload.keyframes = to.payload.keyframes ?? {};
    if (to.payload.keyframes.first && !opts.force) {
      console.log(`- ${from.shot_id} → ${to.shot_id}：已有首帧，跳过（--force 覆盖）`);
      continue;
    }
    to.payload.keyframes.first = pathToFileURL(out).href;
    changed += 1;
    console.log(`✓ ${from.shot_id} 末帧 → ${to.shot_id}.keyframes.first`);
  }

  if (changed) saveShots(dir, shots);
  console.log(`\n${changed} 条链接已写入 shots.json（${rel(dir, keyDir)}）`);
  return 0;
}

/** 从选定 take 生成 timeline.json：默认按剧本时长裁掉 17k+5 网格带来的尾巴。 */
function cmdTimeline(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  const picked = shots.filter((s) => s.selected != null);
  if (picked.length === 0) throw new Error('没有已选定的镜头；先 h3ctl select');

  const clips = picked.map((shot) => {
    const take = (shot.takes ?? []).find((t) => t.take === shot.selected && t.status === 'succeeded');
    if (!take) throw new Error(`${shot.shot_id} 选定的 take ${shot.selected} 不是成功状态`);
    const { duration } = probe(resolve(dir, take.file));
    const want = Number(shot.payload?.duration ?? shot.duration ?? duration);
    const keep = Math.min(want, duration);
    return {
      shot_id: shot.shot_id,
      file: take.file,
      in: Number(shot.payload?.in ?? 0),
      out: Number(keep.toFixed(3)),
      source_duration: Number(duration.toFixed(3)),
      trimmed: duration - keep > 0.01,
    };
  });

  const timeline = { fps: 24, generated_at: new Date().toISOString(), clips };
  writeFileSync(join(dir, 'timeline.json'), `${JSON.stringify(timeline, null, 2)}\n`, 'utf8');

  const total = clips.reduce((s, c) => s + (c.out - c.in), 0);
  for (const c of clips) {
    console.log(`${c.shot_id.padEnd(10)} ${String(c.in).padEnd(5)} → ${String(c.out).padEnd(7)} 源 ${c.source_duration}s${c.trimmed ? '（裁尾）' : ''}`);
  }
  console.log(`\n✓ timeline.json  ${clips.length} 段 / ${total.toFixed(2)}s`);
  return 0;
}

/** 无视觉的技术体检：黑屏 / 死帧 / 重复 take。质检角色先过这一关，再决定要不要看图。 */
function cmdStats(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  const rows = [];
  for (const shot of shots) {
    for (const take of shot.takes ?? []) {
      if (take.status !== 'succeeded') continue;
      if (opts.shot && shot.shot_id !== opts.shot) continue;
      const src = resolve(dir, take.file);
      if (!existsSync(src)) continue;
      const s = stats(src);
      const flags = [];
      if (s.meanLuma < 10) flags.push('近乎黑屏');
      if (s.meanDiff < 1) flags.push('死帧/静止');
      if (s.maxLuma > 250) flags.push('可能过曝');
      rows.push({ shot: shot.shot_id, take: take.take, ...s, flags });
    }
  }
  if (rows.length === 0) throw new Error('没有成功的 take 可体检');

  const seen = new Map();
  for (const r of rows) {
    if (seen.has(r.signature)) r.flags.push(`与 ${seen.get(r.signature)} 重复`);
    else seen.set(r.signature, `${r.shot}#${r.take}`);
  }

  const pad = (s, n) => String(s).padEnd(n);
  console.log(`${pad('shot', 10)}${pad('take', 5)}${pad('luma', 7)}${pad('min', 7)}${pad('max', 7)}${pad('diff', 7)}verdict`);
  for (const r of rows) {
    console.log(`${pad(r.shot, 10)}${pad(r.take, 5)}${pad(r.meanLuma, 7)}${pad(r.minLuma, 7)}${pad(r.maxLuma, 7)}${pad(r.meanDiff, 7)}${r.flags.length ? r.flags.join(' / ') : 'ok'}`);
  }
  const bad = rows.filter((r) => r.flags.length).length;
  console.log(`\n${rows.length} 个 take，${bad} 个有技术问题`);
  return bad ? 1 : 0;
}

/**
 * 关键帧：走 MiniMax 官方 H3-Image（同步、不幂等）。
 * 视频走本地、图像走官方，所以这里不看 H3_PROVIDER。
 */
async function cmdImage(opts) {
  const dir = needProject(opts);
  if (!opts.prompt) throw new Error('缺少 --prompt');
  const { project } = loadProject(dir);

  const references = opts.ref ? String(opts.ref).split(',').map((s) => s.trim()).filter(Boolean).map((p) => (p.startsWith('http') || p.startsWith('mm_file://') ? p : resolveAsset(p))) : [];
  const area = String(opts.area ?? '2K');
  const ratio = String(opts.ratio ?? project.ratio ?? '9:16');
  const n = Number(opts.n ?? 1);
  // 官方价目：t2i 1K/2K 约 $0.022–0.024/张（含 prompt 增强 token），这里按 0.03 保守估
  const unit = Number(process.env.MINIMAX_IMAGE_USD ?? 0.03);
  const est = Number((unit * n).toFixed(4));

  console.log(`图像：${references.length ? '改图' : '文生图'} ${n} 张 / ${references.length ? 'auto' : `${ratio} ${area}`} / 预估 $${est}`);

  if (opts['dry-run']) {
    console.log(JSON.stringify({
      endpoint: references.length ? '/v1/images/edits' : '/v1/images/generations',
      model: process.env.MINIMAX_IMAGE_MODEL ?? 'MiniMax-H3-Image',
      prompt: String(opts.prompt).slice(0, 200),
      references,
      aspect_ratio: references.length ? undefined : ratio,
      area: references.length ? undefined : area,
      n,
    }, null, 2));
    return 0;
  }

  const ledger = readLedger(dir);
  const budget = budgetOf(project, ledger);
  if (budget.unit === 'USD' && budget.used + est > budget.cap && !opts['allow-over-budget']) {
    console.error(`拒绝执行：$${budget.used} + $${est} 超过预算 $${budget.cap}`);
    return 2;
  }

  const prefix = String(opts.out ?? opts.shot ?? 'keyframe');
  const { files, failures } = await generateImage({
    prompt: String(opts.prompt),
    outDir: join(dir, 'keyframes'),
    prefix,
    aspectRatio: ratio,
    area,
    n,
    references,
  });

  for (const f of files) {
    appendEntry(dir, { kind: 'image', shot_id: opts.shot ?? null, status: 'succeeded', cost_usd: est / Math.max(1, files.length), file: rel(dir, f.file), size: f.size });
    console.log(`✓ ${rel(dir, f.file)}  ${f.size}`);
  }
  for (const failure of failures) {
    appendEntry(dir, { kind: 'image', shot_id: opts.shot ?? null, status: 'failed', error: failure.message ?? String(failure) });
    console.error(`✗ ${failure.message ?? JSON.stringify(failure)}`);
  }
  console.log(`\n${files.length} 张成功${failures.length ? `，${failures.length} 张被拒` : ''}；图像不走 GPU 预算`);
  return files.length > 0 ? 0 : 1;
}

/** 闸门：从 persona 里的一句话，变成能拦人的约束。 */
function cmdGate(opts) {
  const dir = needProject(opts);
  const { project } = loadProject(dir);
  const gates = gatesOf(project);

  if (!opts.name) {
    for (const name of GATE_ORDER) {
      const state = gates[name];
      const mark = state === 'approved' ? '✓' : '·';
      console.log(`${mark} ${name.padEnd(12)} ${state}`);
    }
    console.log(`\n版本上限：explore 需要 ${requiredGates('explore').join(' + ')}；final/hero 需要 ${requiredGates('final').join(' + ')}`);
    return 0;
  }

  const name = String(opts.name);
  if (!GATE_ORDER.includes(name)) throw new Error(`未知闸门 ${name}；可用：${GATE_ORDER.join(' / ')}`);

  const next = opts.status
    ? String(opts.status)
    : opts.approve
      ? 'approved'
      : gates[name] === 'approved' ? 'pending' : 'approved';

  const by = normalizeBy(opts.by);
  project.gates = { ...gates, [name]: next };
  if (next === 'approved') {
    project.approvals = [...(project.approvals ?? []).filter((a) => a.gate !== name), { gate: name, by, at: new Date().toISOString() }];
  } else {
    project.approvals = (project.approvals ?? []).filter((a) => a.gate !== name);
  }
  saveProject(dir, project);
  appendEntry(dir, { kind: 'gate', gate: name, status: next, by });
  console.log(`✓ ${name} → ${next}（${by}）`);
  return 0;
}

/** 提交前校验：把角色之间的契约错误挡在渲染之前，而不是等 10 分钟后才炸。 */
function cmdValidate(opts) {
  const dir = needProject(opts);
  const { project, shots } = loadProject(dir);
  const tier = String(opts.tier ?? 'final');
  const problems = [];
  const warnings = [];
  const ids = new Set();

  if (shots.length === 0) problems.push('shots.json 为空');

  for (const shot of shots) {
    if (!shot.shot_id) { problems.push('存在没有 shot_id 的镜头'); continue; }
    if (ids.has(shot.shot_id)) problems.push(`${shot.shot_id}: shot_id 重复`);
    ids.add(shot.shot_id);

    try {
      buildShot(shot, project, tier, { provider: provider() });
    } catch (err) {
      problems.push(err.message);
    }

    if (!shot.intent && !shot.payload?.prompt) warnings.push(`${shot.shot_id}: 既没有 intent 也没有 payload.prompt`);

    const lockedRefs = Object.entries(project.refs ?? {}).filter(([k, v]) => k !== 'candidates' && v?.file);
    if (lockedRefs.length > 0 && !(shot.payload?.references ?? []).some((r) => r.type === 'image')) {
      warnings.push(`${shot.shot_id}: 项目已锁定 ${lockedRefs.map(([k]) => k).join('/')} 参考图，但这一镜没有 references —— 产品/人物会漂移`);
    }

    for (const take of shot.takes ?? []) {
      if (take.status === 'succeeded' && take.file && !existsSync(resolve(dir, take.file))) {
        problems.push(`${shot.shot_id} take-${take.take}: 文件缺失 ${take.file}`);
      }
    }

    if (shot.selected != null) {
      const take = (shot.takes ?? []).find((t) => t.take === shot.selected && t.status === 'succeeded');
      if (!take) problems.push(`${shot.shot_id}: selected=${shot.selected} 但该 take 不是成功状态`);
    }

    for (const [position, uri] of Object.entries(shot.payload?.keyframes ?? {})) {
      if (typeof uri !== 'string' || !uri.startsWith('file://')) continue;
      try {
        if (!existsSync(fileURLToPath(uri))) problems.push(`${shot.shot_id}: keyframes.${position} 指向不存在的文件`);
      } catch {
        problems.push(`${shot.shot_id}: keyframes.${position} 不是合法的 file:// URI`);
      }
    }
  }

  for (const warning of warnings) console.warn(`warn: ${warning}`);
  for (const problem of problems) console.error(`error: ${problem}`);
  console.log(`${shots.length} 镜，${problems.length} 个错误，${warnings.length} 个警告（校验档位 ${tier}）`);
  return problems.length ? 1 : 0;
}

/**
 * 重放一个已存档的 take：读回当初原样发出的 body，重新提交。
 * 这是"交付可复现"的最后一环——没有它，重抽出来的永远是"另一个版本"。
 */
async function cmdReproduce(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  const shot = shots.find((s) => s.shot_id === opts.shot);
  if (!shot) throw new Error(`没有 ${opts.shot} 这一镜`);
  const takeNo = Number(opts.take ?? shot.selected);
  const take = (shot.takes ?? []).find((t) => t.take === takeNo && t.status === 'succeeded');
  if (!take) throw new Error(`${opts.shot} 没有成功的 take ${takeNo}`);
  if (!take.payload_file) throw new Error(`${opts.shot} take ${takeNo} 没有 payload 存档（早于可复现改造）`);

  const archive = readJson(resolve(dir, take.payload_file));
  if (archive.provider !== provider()) {
    console.warn(`警告：存档来自 provider=${archive.provider}，当前是 ${provider()}，结果不会一致`);
  }
  console.log(`重放 ${opts.shot} #${takeNo}：${take.payload_file}（seed=${archive.seed ?? '-'}，steps=${archive.steps ?? '-'}）`);
  if (opts['dry-run']) {
    console.log(JSON.stringify(archive.body, null, 2));
    return 0;
  }

  const { id: taskId } = await createTask(archive.body);
  const started = Date.now();
  const task = await waitForTask(taskId, (s) => console.log(`  重放 → ${s}`));
  if (task.status !== 'succeeded') throw new Error(`重放失败：${JSON.stringify(task.error ?? task.status).slice(0, 300)}`);

  const rel = `renders/${shot.shot_id}/take-${takeNo}-repro.mp4`;
  const abs = resolve(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  await downloadTask(taskId, task.url, abs);
  const gpuSeconds = isLocal() ? Math.round((Date.now() - started) / 1000) : 0;
  appendEntry(dir, { shot_id: shot.shot_id, take: takeNo, tier: 'repro', status: 'succeeded', task_id: taskId, gpu_seconds: gpuSeconds, file: rel, payload_file: take.payload_file });
  console.log(`✓ ${rel}${isLocal() ? ` (${gpuSeconds}s GPU)` : ''}`);
  console.log('对比原片是否一致：node bundle/bin/h3ctl.mjs manifest --project <dir>');
  return 0;
}

/**
 * 确定性交付：不再让 agent 决定用哪条、切哪里。
 * 规则：有 qa pass 的镜头按 shot 顺序入片；没 qa 的用已选中的；两步都没有就报错。
 */
function cmdCut(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  const qaDir = join(dir, 'qa');
  const decisions = [];
  const blockers = [];

  for (const shot of shots) {
    const qaFile = join(qaDir, `${shot.shot_id}.json`);
    const verdict = existsSync(qaFile) ? readJson(qaFile) : null;
    const qaTake = verdict?.take != null ? Number(verdict.take) : null;

    if (verdict?.overall === 'pass') {
      shot.selected = qaTake;
      shot.selected_by = 'qa';
      decisions.push(`${shot.shot_id}: qa pass → take ${qaTake}`);
      continue;
    }
    if (shot.selected != null && String(shot.selected_by ?? '').startsWith('human')) {
      decisions.push(`${shot.shot_id}: 沿用人工选定 take ${shot.selected}${verdict ? `（qa=${verdict.overall}）` : '（无 qa 记录）'}`);
      continue;
    }
    if (shot.selected != null) {
      blockers.push(`${shot.shot_id}: take ${shot.selected} 是 agent 选的，但没有 qa pass（qa=${verdict?.overall ?? '缺'}）；交付只认人工选定或 qa pass`);
      continue;
    }
    blockers.push(`${shot.shot_id}: 既没有 qa pass，也没有人工选定`);
  }

  if (blockers.length > 0) {
    for (const b of blockers) console.error(`✗ ${b}`);
    console.error(`\n拒绝出片：${blockers.length} 个镜头没有合格依据。`);
    return 1;
  }

  saveShots(dir, shots);
  for (const line of decisions) console.log(`· ${line}`);

  // 内容检查：整条片子由同一个文件拼成，几乎必然是占位素材或误选
  const files = [];
  for (const shot of shots) {
    if (shot.selected == null) continue;
    const take = (shot.takes ?? []).find((x) => x.take === shot.selected && x.status === 'succeeded');
    if (!take) continue;
    const abs = resolve(dir, take.file);
    if (existsSync(abs)) files.push({ shot: shot.shot_id, file: abs, sha: createHash('sha256').update(readFileSync(abs)).digest('hex') });
  }
  const distinct = new Set(files.map((f) => f.sha)).size;
  if (files.length > 1 && distinct === 1 && !opts['allow-duplicates']) {
    console.error(`✗ 拒绝出片：${files.length} 个镜头逐字节相同（同一段素材），这是占位素材或误选的典型症状。`);
    console.error('  确认要出这种片子就加 --allow-duplicates。');
    return 1;
  }
  console.log(`· 素材检查：${files.length} 个镜头，${distinct} 个不同文件`);

  const chained = cmdChain({ project: dir });
  if (chained !== 0) return chained;
  const timed = cmdTimeline({ project: dir });
  if (timed !== 0) return timed;
  return cmdAssemble({ project: dir, out: opts.out });
}

/** 构建清单：把"这一版成片由什么生成"钉死，供归档与比对。 */
function cmdManifest(opts) {
  const dir = needProject(opts);
  const { project, shots } = loadProject(dir);
  const master = resolve(dir, String(opts.out ?? 'out/master.mp4'));
  const timelineFile = join(dir, 'timeline.json');

  const takes = [];
  for (const shot of shots) {
    if (shot.selected == null) continue;
    const take = (shot.takes ?? []).find((t) => t.take === shot.selected && t.status === 'succeeded');
    if (!take) continue;
    const abs = resolve(dir, take.file);
    takes.push({
      shot_id: shot.shot_id,
      take: take.take,
      file: take.file,
      sha256: existsSync(abs) ? createHash('sha256').update(readFileSync(abs)).digest('hex') : null,
      payload_sha: take.payload_sha ?? null,
      payload_file: take.payload_file ?? null,
    });
  }

  const shas = new Set(takes.map((x) => x.sha256).filter(Boolean));
  const baseUrl = process.env.H3_LOCAL_BASE_URL ?? process.env.MINIMAX_BASE_URL ?? null;
  const manifest = {
    project: project.slug ?? null,
    gates: gatesOf(project),
    base_url: baseUrl,
    distinct_takes: shas.size,
    simulated: takes.length > 1 && shas.size === 1,
    final_gate_pending: gatesOf(project).final !== 'approved',
    generated_at: new Date().toISOString(),
    provider: provider(),
    base_url: process.env.H3_LOCAL_BASE_URL ?? process.env.MINIMAX_BASE_URL ?? null,
    node: process.version,
    takes,
    timeline: existsSync(timelineFile) ? readJson(timelineFile) : null,
    master: existsSync(master)
      ? { file: rel(dir, master), sha256: createHash('sha256').update(readFileSync(master)).digest('hex'), bytes: readFileSync(master).length }
      : null,
  };

  const outFile = join(dir, 'manifest.json');
  writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`✓ manifest.json  ${takes.length} 个 take`);
  if (manifest.master) console.log(`  master ${manifest.master.sha256.slice(0, 16)}…  ${manifest.master.bytes} B`);
  return 0;
}

/** --by 允许 agent / human / human:<name>；具名的人才算可归档的签字。 */
function normalizeBy(raw) {
  const value = String(raw ?? 'agent');
  if (value === 'agent') return 'agent';
  if (value === 'human') return 'human';
  if (/^human:[\w.-]+$/.test(value)) return value;
  throw new Error('--by 只能是 agent、human 或 human:<名字>');
}

/**
 * 审片包：一张 storyboard 长图 + 一页数字，让人在一个制品上做决定。
 * 不渲染、不改任何状态。
 */

/**
 * 剧本闸门用的审片包：这时候还没有任何 take，但人要做"这个结构过不过"的决定，
 * 所以必须把镜头表本身摆到人面前——只给文件路径等于让人盲批。
 */
function reviewScript(dir, project, shots) {
  const rows = shots.map((s, i) => ({
    n: i + 1,
    id: s.shot_id,
    beat: s.beat ?? '',
    sec: Number(s.payload?.duration ?? s.duration ?? 0),
    intent: String(s.intent ?? s.payload?.prompt ?? '').replace(/\s+/g, ' ').slice(0, 60),
  }));
  const total = rows.reduce((sum, r) => sum + r.sec, 0);
  const gates = gatesOf(project);
  const bible = project.style_bible ?? {};

  const table = [
    '| # | 镜号 | 节拍 | 秒 | 一句画面 |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.n} | ${r.id} | ${r.beat} | ${r.sec} | ${r.intent} |`),
  ].join('\n');

  const kfDir = join(dir, 'keyframes');
  const kfs = existsSync(kfDir) ? readdirSync(kfDir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).map((f) => `keyframes/${f}`) : [];
  const locked = Object.entries(project.refs ?? {}).filter(([k, v]) => k !== 'candidates' && v?.file).map(([k, v]) => `${k} → ${v.file}（${v.by ?? '-'}）`);

  const head = [
    `镜头表（${rows.length} 镜 / 共 ${total}s）`,
    '',
    table,
    '',
    `风格：${bible.palette ?? '-'}；镜头：${bible.lens ?? '-'}`,
    `闸门：script=${gates.script} style_lock=${gates.style_lock} final=${gates.final}`,
    '',
    kfs.length > 0 ? `视觉方向（${kfs.length} 张，务必一起给人看）：\n${kfs.map((f) => `  - ${f}`).join('\n')}` : '还没有关键帧：可以先跑 h3ctl sheet 出 3 张方向图，再一起给人看。',
    locked.length > 0 ? `已锁定参考：\n${locked.map((l) => `  - ${l}`).join('\n')}` : '参考资产：未锁定',
  ].join('\n');

  const outDir = join(dir, 'review');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'script-packet.md'), `# 剧本审片包\n\n${head}\n`, 'utf8');

  console.log(head);
  console.log('');
  console.log('（还没有 take，所以只有文字版；批准后才会渲第一镜做风格锁定）');
  return 0;
}

function cmdReview(opts) {
  const dir = needProject(opts);
  const { project, shots } = loadProject(dir);
  const picked = [];
  const missing = [];

  const anyTake = shots.some((s) => (s.takes ?? []).some((x) => x.status === 'succeeded'));
  if (!anyTake) return reviewScript(dir, project, shots);

  for (const shot of shots) {
    const qaFile = join(dir, 'qa', `${shot.shot_id}.json`);
    const verdict = existsSync(qaFile) ? readJson(qaFile) : null;
    const succeeded = (shot.takes ?? []).filter((x) => x.status === 'succeeded');
    let take = null;
    let basis = '';
    if (verdict?.overall === 'pass') {
      take = succeeded.find((x) => x.take === Number(verdict.take)) ?? null;
      basis = 'qa pass';
    } else if (shot.selected != null) {
      take = succeeded.find((x) => x.take === Number(shot.selected)) ?? null;
      basis = String(shot.selected_by ?? 'agent');
    } else if (succeeded.length > 0) {
      take = succeeded[succeeded.length - 1];
      basis = '最新 take（未选定）';
    }
    if (!take) { missing.push(shot.shot_id); continue; }
    picked.push({ shot, take, verdict, basis, abs: resolve(dir, take.file) });
  }

  if (picked.length === 0) {
    const anyTakes = shots.some((s) => (s.takes ?? []).length > 0);
    throw new Error(anyTakes
      ? '没有可审的 take：现有 take 都被作废了（superseded），先重新渲染'
      : '没有可审的 take：这个项目还没渲染过');
  }

  const frames = picked.map((p) => {
    const { duration } = probe(p.abs);
    return { file: p.abs, atSeconds: Math.min(1.2, Math.max(0.2, duration * 0.5)) };
  });
  const sheetDir = join(dir, 'review');
  mkdirSync(sheetDir, { recursive: true });
  const sheet = resolve(sheetDir, 'storyboard.jpg');
  storyboard(frames, sheet);

  const total = picked.reduce((s, p) => s + Number(p.shot.payload?.duration ?? p.shot.duration ?? 0), 0);
  const gates = gatesOf(project);
  const lines = [
    `# 审片包 · ${project.slug ?? 'project'}`,
    '',
    `![storyboard](storyboard.jpg)`,
    '',
    '| # | 镜号 | 节拍 | 秒 | take | 质检 | 提示词后缀 |',
    '|---|---|---|---|---|---|---|',
    ...picked.map((p, i) => {
      const tail = (p.shot.payload?.prompt ?? '').trim().split('\n').pop() ?? '';
      return `| ${i + 1} | ${p.shot.shot_id} | ${p.shot.beat ?? ''} | ${p.shot.payload?.duration ?? p.shot.duration} | ${p.take.take} | ${p.verdict?.overall ?? '无记录'} | ${p.basis} | ${tail} |`;
    }),
    '',
    `- 总时长 ${total}s，${picked.length} 镜${missing.length ? `，缺 ${missing.join('/')}` : ''}`,
    `- 闸门：script=${gates.script} style_lock=${gates.style_lock} final=${gates.final}`,
    `- 审批记录：${(project.approvals ?? []).map((a) => `${a.gate}@${a.by}`).join(', ') || '无'}`,
  ];
  writeFileSync(join(sheetDir, 'packet.md'), `${lines.join('\n')}\n`, 'utf8');

  console.log(`✓ ${rel(dir, sheet)}  ${picked.length} 镜竖排（每镜取中段一帧）`);
  console.log(`✓ ${rel(dir, join(sheetDir, 'packet.md'))}`);
  console.log(`\n总时长 ${total}s；闸门 script=${gates.script} style_lock=${gates.style_lock} final=${gates.final}`);
  for (const p of picked) {
    console.log(`  ${p.shot.shot_id}  ${p.shot.payload?.duration ?? p.shot.duration}s  take-${p.take.take}  qa=${p.verdict?.overall ?? '-'}  ${p.shot.beat ?? ''}`);
  }
  console.log('\n建议的提问：这张 storyboard 过不过？（过 / 改第 N 镜 / 重来一版）');
  return 0;
}


/**
 * 参考资产表：先生成并锁定"这就是那只瓶子/那个人"，再谈分镜。
 * 未锁定前每镜用文字描述长相 = 每条 take 换一个产品（实测过）。
 */
async function cmdSheet(opts) {
  const dir = needProject(opts);
  const { project, shots } = loadProject(dir);
  const type = String(opts.type ?? 'product');
  if (!['product', 'character'].includes(type)) throw new Error('--type 只能是 product 或 character');
  project.refs = project.refs ?? {};

  if (opts.lock) {
    const index = Number(opts.lock);
    const candidates = project.refs.candidates?.[type] ?? [];
    const pick = candidates.find((c) => c.index === index);
    if (!pick) throw new Error(`没有候选 #${index}；先跑 sheet --prompt 生成，现有：${candidates.map((c) => '#' + c.index).join(' ') || '无'}`);
    const by = normalizeBy(opts.by);
    project.refs[type] = { file: pick.file, sha256: pick.sha256, by, at: new Date().toISOString() };
    saveProject(dir, project);
    appendEntry(dir, { kind: 'ref-lock', ref: type, file: pick.file, by });
    console.log(`✓ 锁定 ${type} 参考：${pick.file}（${by}）`);

    if (opts.apply) {
      const uri = pathToFileURL(resolve(dir, pick.file)).href;
      let touched = 0;
      for (const shot of shots) {
        shot.payload = shot.payload ?? {};
        const refs = shot.payload.references ?? [];
        if (refs.some((r) => r.uri === uri)) continue;
        shot.payload.references = [...refs, { type: 'image', uri }];
        shot.payload.aspectRatio = shot.payload.aspectRatio ?? project.ratio;
        touched += 1;
      }
      saveShots(dir, shots);
      console.log(`✓ 已注入 ${touched} 个镜头（references: image）：这些镜头会走 ref2va，比例需显式写死`);
    }
    return 0;
  }

  if (!opts.prompt) throw new Error('缺少 --prompt（要生成参考图，描述这只产品/这个人）');
  const n = Number(opts.n ?? 3);
  const area = String(opts.area ?? '2K');
  const unit = Number(process.env.MINIMAX_IMAGE_USD ?? 0.03);
  console.log(`生成 ${n} 张 ${type} 参考图 / ${area} / 预估 ${(unit * n).toFixed(2)}`);

  if (opts['dry-run']) {
    console.log(JSON.stringify({ endpoint: '/v1/images/generations', model: process.env.MINIMAX_IMAGE_MODEL ?? 'MiniMax-H3-Image', prompt: String(opts.prompt).slice(0, 160), aspect_ratio: project.ratio ?? '9:16', area, n }, null, 2));
    return 0;
  }

  const { files, failures } = await generateImage({ prompt: String(opts.prompt), outDir: join(dir, 'keyframes'), prefix: `ref-${type}`, aspectRatio: String(project.ratio ?? '9:16'), area, n });
  if (files.length === 0) throw new Error(`一张都没生成：${failures.map((f) => f.message).join('; ')}`);

  project.refs.candidates = project.refs.candidates ?? {};
  project.refs.candidates[type] = files.map((f, i) => ({
    index: i + 1,
    file: rel(dir, f.file),
    sha256: createHash('sha256').update(readFileSync(f.file)).digest('hex'),
    size: f.size,
  }));
  saveProject(dir, project);
  for (const c of project.refs.candidates[type]) {
    appendEntry(dir, { kind: 'image', ref: type, status: 'succeeded', cost_usd: Number((unit).toFixed(4)), file: c.file, size: c.size });
    console.log(`  #${c.index}  ${c.file}  ${c.size}`);
  }
  console.log(`\n看一下这几张，选定就锁：#` + project.refs.candidates[type].map((c) => c.index).join(' / #'));
  console.log(`  h3ctl sheet --project ${dir} --type ${type} --lock <n> --by human:<名字> --apply`);
  return 0;
}


/**
 * 作废已选/已渲的 take：锁定参考资产或改了 prompt 之后，旧 take 不再代表当前意图。
 * 不删文件，只把状态改成 superseded，保留审计链。
 */
function cmdInvalidate(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  let count = 0;
  for (const shot of shots) {
    if (opts.shot && shot.shot_id !== opts.shot) continue;
    if (shot.selected != null) { shot.selected = null; delete shot.selected_by; }
    for (const take of shot.takes ?? []) {
      if (take.status === 'succeeded') { take.status = 'superseded'; count += 1; }
    }
  }
  saveShots(dir, shots);
  appendEntry(dir, { kind: 'invalidate', shot: opts.shot ?? 'all', takes: count, by: normalizeBy(opts.by) });
  console.log(`✓ 作废 ${count} 个 take，清空选定（文件保留）`);
  return 0;
}


/** 打印状态机给出的下一步；--json 供程序读。只读，不执行任何动作。 */
function cmdNext(opts) {
  const dir = needProject(opts);
  const step = computeNext(dir, { from: opts.from });
  if (opts.json) {
    console.log(JSON.stringify(step, null, 2));
    return 0;
  }
  console.log(`\n[${step.stage}] ${step.headline}`);
  if (step.blocked?.length) {
    console.log('\n阻塞原因：');
    for (const b of step.blocked) console.log(`  - ${b}`);
  }
  if (step.tool) console.log(`\n谁来做：${step.tool}`);
  if (step.do?.length) {
    console.log('\n怎么做：');
    step.do.forEach((line, i) => console.log(`  ${i + 1}) ${line}`));
  }
  if (step.prompt) console.log(`\n要给的提示词：\n${step.prompt.split('\n').map((l) => '  ' + l).join('\n')}`);
  if (step.notes) console.log(`\n注意：${step.notes}`);
  console.log('');
  return 0;
}


/**
 * 起一个契约忠实的假 H3 服务（前台常驻）。没有 GPU 时用它跑通整条链路。
 * 参数：--port 30010 --latency 1500 --fail-rate 0 --warmup 0
 */
async function cmdMock(opts) {
  const { startMockServer } = await import('../mock/server.mjs');
  const server = await startMockServer({
    host: String(opts.host ?? '127.0.0.1'),
    port: Number(opts.port ?? process.env.MOCK_PORT ?? 30010),
    latencyMs: Number(opts.latency ?? process.env.MOCK_LATENCY_MS ?? 1500),
    failRate: Number(opts['fail-rate'] ?? process.env.MOCK_FAIL_RATE ?? 0),
    warmupMs: Number(opts.warmup ?? process.env.MOCK_WARMUP_MS ?? 0),
    ...(opts.fixture ? { fixture: resolve(String(opts.fixture)) } : {}),
  });
  console.log(`mock H3 on ${server.url}（契约：/v1/videos、/v1/videos/{id}、/v1/videos/{id}/content、/health）`);
  console.log(`把它指给 h3ctl：H3_PROVIDER=local  H3_LOCAL_BASE_URL=${server.url}`);
  console.log('Ctrl+C 停止。它只回放同一段 fixture，不能验证画质。');
  await new Promise((resolveStop) => {
    process.on('SIGINT', () => server.close().then(resolveStop));
    process.on('SIGTERM', () => server.close().then(resolveStop));
  });
  return 0;
}


/** 建一个项目骨架：一句话需求进来之前，至少得有个 project.json。 */
function cmdInit(opts) {
  const slug = String(opts.slug ?? '').trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error('缺少 --slug（小写字母、数字、连字符），例如 --slug xieli-milky');
  const dir = resolve(String(opts.dir ?? join('.local', 'projects', slug)));
  const existing = join(dir, 'project.json');
  if (existsSync(existing)) {
    if (!opts.force) throw new Error(`${dir} 已经有 project.json；确认要覆盖才加 --force（会先备份）`);
    const backup = `${existing}.bak-${Date.now()}`;
    copyFileSync(existing, backup);
    console.warn(`警告：覆盖已有配置，原文件已备份到 ${backup}`);
  }

  const project = {
    slug,
    platform: String(opts.platform ?? 'douyin'),
    ratio: String(opts.ratio ?? '9:16'),
    target_sec: Number(opts.sec ?? 15),
    style_bible: { palette: '', lens: '', banned: [] },
    tiers: {
      explore: { model: 'MiniMax-H3', resolution: '768P' },
      final: { model: 'MiniMax-H3', resolution: '768P' },
    },
    budget: { cap_gpu_minutes: Number(opts['gpu-minutes'] ?? 20), max_takes_per_shot: Number(opts['max-takes'] ?? 3) },
    gates: { script: 'draft', style_lock: 'pending', final: 'pending' },
  };

  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'project.json'), `${JSON.stringify(project, null, 2)}\n`, 'utf8');
  if (!existsSync(join(dir, 'shots.json')) && !opts['no-shots']) writeFileSync(join(dir, 'shots.json'), '[]\n', 'utf8');
  console.log(`✓ ${join(dir, 'project.json')}`);
  console.log(`  比例 ${project.ratio} · 目标 ${project.target_sec}s · 预算 ${project.budget.cap_gpu_minutes} GPU 分钟 · 闸门全未批`);
  console.log(`\n下一步：h3ctl next --project ${dir}`);
  return 0;
}

function cmdSelect(opts) {
  const dir = needProject(opts);
  const { shots } = loadProject(dir);
  const shot = shots.find((s) => s.shot_id === opts.shot);
  if (!shot) throw new Error(`没有 ${opts.shot} 这一镜`);
  const takeNo = Number(opts.take);
  const take = (shot.takes ?? []).find((t) => t.take === takeNo && t.status === 'succeeded');
  if (!take) throw new Error(`${opts.shot} 没有成功的 take ${opts.take}`);
  const by = normalizeBy(opts.by);
  shot.selected = takeNo;
  shot.selected_by = by;
  saveShots(dir, shots);
  console.log(`✓ ${opts.shot} 选定 take ${takeNo}（${by}）→ ${take.file}`);
  return 0;
}

function cmdAssemble(opts) {
  const dir = needProject(opts);
  const timelineFile = join(dir, 'timeline.json');

  // 有 timeline 就按它剪（含裁剪）；没有就整段拼已选定的 take
  let clips;
  if (existsSync(timelineFile) && !opts['no-timeline']) {
    const timeline = readJson(timelineFile);
    if (!Array.isArray(timeline.clips) || timeline.clips.length === 0) throw new Error('timeline.json 里没有 clips');
    clips = timeline.clips.map((c) => ({
      file: resolve(dir, c.file),
      start: c.in ?? 0,
      end: c.out,
    }));
    console.log(`按 timeline.json：${clips.length} 段`);
  } else {
    const { shots } = loadProject(dir);
    const picked = shots.filter((s) => s.selected != null);
    if (picked.length === 0) throw new Error('没有已选定的镜头；先 h3ctl select');
    clips = picked.map((shot) => {
      const take = (shot.takes ?? []).find((t) => t.take === shot.selected && t.status === 'succeeded');
      if (!take) throw new Error(`${shot.shot_id} 选定的 take ${shot.selected} 不是成功状态`);
      return resolve(dir, take.file);
    });
  }

  const out = resolve(dir, String(opts.out ?? 'out/master.mp4'));
  mkdirSync(dirname(out), { recursive: true });
  const result = concat(clips, out, {
    onProgress: ({ W, H, clips: infos, silenceInputs }) => console.log(`拼接 ${infos.length} 段 → ${W}×${H}（补静音 ${silenceInputs} 段）`),
  });
  console.log(`✓ ${out}  ${result.width}×${result.height}  ${result.duration.toFixed(2)}s`);
  return 0;
}

function cmdSelftest() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };
  const throws = (fn, msg) => { let hit = false; try { fn(); } catch { hit = true; } assert(hit, msg); };

  const project = { ratio: '9:16', tiers: DEFAULT_TIERS };
  const shot = { shot_id: 's1', intent: 'a cat', duration: 5 };

  const canonical = buildShot(shot, project, 'explore', { provider: 'local' });
  assert(canonical.aspectRatio === '9:16', '纯文本继承项目比例');
  assert(canonical.resolution === '768P', '本地只有 768P');

  const local = toLocalRequest(canonical);
  assert(local.task === 't2va' && local.conditions.length === 0, 't2v 应无 conditions');
  assert(local.target.short_edge === 768, '本地短边固定 768');
  assert(local.model.includes('MiniMax-H3'), '本地 model 用 Hub id');

  const cloud = toCloudRequest({ ...canonical, resolution: '768P', model: 'MiniMax-H3' });
  assert(cloud.content[0].type === 'text', '云端是 content[] 结构');
  assert(cloud.ratio === '9:16', '云端纯文本用显式比例');

  const fl = buildShot(
    { ...shot, payload: { keyframes: { first: 'file:///a.png', last: 'file:///b.png' } } },
    project, 'final', { provider: 'local' },
  );
  assert(fl.aspectRatio === 'auto', '有关键帧时 auto');
  const flBody = toLocalRequest(fl);
  assert(flBody.task === 'fl2va', '首尾帧走 fl2va');
  assert(flBody.conditions.map((c) => c.frame_index).join(',') === '0,-1', 'frame_index 顺序 0,-1');

  const ref = buildShot(
    { ...shot, payload: { aspectRatio: '9:16', references: [{ type: 'image', uri: 'file:///d.png' }] } },
    project, 'final', { provider: 'local' },
  );
  assert(toLocalRequest(ref).task === 'ref2va', '有参考素材走 ref2va');

  throws(() => buildShot({ ...shot, duration: 3 }, project, 'final', { provider: 'local' }), 'duration=3 应被拒绝');
  throws(() => buildShot({ ...shot, duration: 16 }, project, 'final', { provider: 'local' }), 'duration=16 应被拒绝');
  throws(() => buildShot(shot, { ratio: '9:16', tiers: { final: { model: 'x', resolution: '2K' } } }, 'final', { provider: 'local' }), '本地 2K 应被拒绝');
  throws(() => buildShot({ ...shot, payload: { aspectRatio: 'auto' } }, project, 'final', { provider: 'local' }), '无关键帧用 auto 应被拒绝');

  assert(framesFor(5) === 124, '5s → 124 帧');
  assert(snappedSeconds(5) === 5.167, '5s 吸附到 5.167s');
  assert(framesFor(4) === 107, '4s 吸附到 107 帧（约 4.46s）');
  assert(framesFor(15) === 362, '15s 封顶 362 帧');

  assert(sha256({ a: 1 }) === sha256({ a: 1 }), 'sha256 稳定');
  assert(sha256({ a: 1 }) !== sha256({ a: 2 }), 'sha256 区分内容');

  // BOM：PowerShell 5.1 / 记事本会写 BOM，JSON.parse 必须还能吃
  const tmp = resolve('projects', '.bom-probe.json');
  mkdirSync(dirname(tmp), { recursive: true });
  writeFileSync(tmp, `\uFEFF${JSON.stringify({ ok: 1 })}`, 'utf8');
  assert(readJson(tmp).ok === 1, '带 BOM 的 JSON 应可解析');
  rmSync(tmp, { force: true });
  console.log('selftest ok');
  return 0;
}

function usage() {
  console.log(`h3ctl — MiniMax H3 传输层（本地 SGLang / 云端平台）

  node bundle/bin/h3ctl.mjs health  [--project <dir>]
  node bundle/bin/h3ctl.mjs status  --project <dir>
  node bundle/bin/h3ctl.mjs cost    --project <dir>
  node bundle/bin/h3ctl.mjs plan    --project <dir> --tier explore|final|hero
  node bundle/bin/h3ctl.mjs render  --project <dir> --tier explore [--only a,b]
                              [--max-takes 2] [--dry-run] [--allow-over-budget]
  node bundle/bin/h3ctl.mjs select  --project <dir> --shot shot-01 --take 1
  node bundle/bin/h3ctl.mjs gate    --project <dir> [--name script|style_lock|final] [--approve|--status <s>]
  node bundle/bin/h3ctl.mjs validate --project <dir> [--tier final]
  node bundle/bin/h3ctl.mjs cut       --project <dir> [--out out/master.mp4]
  node bundle/bin/h3ctl.mjs reproduce --project <dir> --shot shot-01 --take 1 [--dry-run]
  node bundle/bin/h3ctl.mjs manifest  --project <dir>
  node bundle/bin/h3ctl.mjs review    --project <dir>
  node bundle/bin/h3ctl.mjs sheet     --project <dir> --prompt "..." [--n 3] [--dry-run]
  node bundle/bin/h3ctl.mjs sheet     --project <dir> --type product --lock 1 --by human:<名字> [--apply]
  node bundle/bin/h3ctl.mjs invalidate --project <dir> [--shot shot-01] [--by human:<名字>]
  node bundle/bin/h3ctl.mjs next      --project <dir> [--from <stage>] [--json]
  node bundle/bin/h3ctl.mjs mock      [--port 30010] [--latency 1500] [--fail-rate 0] [--warmup 0]
  node bundle/bin/h3ctl.mjs init      --slug <名字> [--sec 15] [--ratio 9:16] [--dir <dir>]
  node bundle/bin/h3ctl.mjs frames  --project <dir> [--shot shot-01] [--take 1] [--frames 6]
  node bundle/bin/h3ctl.mjs stats   --project <dir> [--shot shot-01]
  node bundle/bin/h3ctl.mjs image   --project <dir> --prompt "..." [--shot shot-01] [--ref a.png,b.png]
                              [--ratio 9:16] [--area 2K] [--n 1] [--dry-run]
  node bundle/bin/h3ctl.mjs chain   --project <dir> [--loop] [--force]
  node bundle/bin/h3ctl.mjs timeline --project <dir>
  node bundle/bin/h3ctl.mjs assemble --project <dir> [--out out/master.mp4] [--no-timeline]
  node bundle/bin/h3ctl.mjs upload  --file keyframes/hero.png
  node bundle/bin/h3ctl.mjs selftest

  环境：H3_PROVIDER=local|cloud；本地 H3_LOCAL_BASE_URL（默认 :30010）、H3_LOCAL_MODEL、
        H3_STEPS；云端 MINIMAX_API_KEY、MINIMAX_BASE_URL`);
  return 0;
}

/** 供工具层调用：执行一条 CLI 命令，返回退出码。 */
export async function main(argv) {
  const { command, opts } = parseArgs(argv);
  const table = {
    status: cmdStatus,
    cost: cmdCost,
    plan: (o) => cmdRender({ ...o, 'dry-run': true }),
    render: cmdRender,
    select: cmdSelect,
    frames: cmdFrames,
    stats: cmdStats,
    image: cmdImage,
    gate: cmdGate,
    validate: cmdValidate,
    cut: cmdCut,
    reproduce: cmdReproduce,
    manifest: cmdManifest,
    review: cmdReview,
    sheet: cmdSheet,
    invalidate: cmdInvalidate,
    next: cmdNext,
  mock: cmdMock,
  init: cmdInit,
    chain: cmdChain,
    timeline: cmdTimeline,
    regen: cmdRegen,
    upload: cmdUpload,
    assemble: cmdAssemble,
    health: cmdHealth,
    selftest: cmdSelftest,
  };
  try {
    return await (table[command] ?? usage)(opts);
  } catch (err) {
    console.error(`error: ${err.message}`);
    return 1;
  }
}

// 直接 node bundle/bin/h3ctl.mjs ... 时才自动跑
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  process.exitCode = await main(process.argv.slice(2));
}
