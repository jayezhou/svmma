import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateShot } from './capabilities.mjs';

// 开源 H3-Base 只有 768 短边；2K 是平台侧的 Regenerate-2K，本地不存在。
export const DEFAULT_TIERS = {
  explore: { model: 'MiniMax-H3', resolution: '768P' },
  final: { model: 'MiniMax-H3', resolution: '768P' },
  hero: { model: 'MiniMax-H3', resolution: '2K' },
};

/** 读 JSON 文本：Windows 上 PowerShell 5.1 / 记事本会写 BOM，JSON.parse 会直接炸。 */
export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

export function loadProject(dir) {
  const projectFile = join(dir, 'project.json');
  const shotsFile = join(dir, 'shots.json');
  if (!existsSync(projectFile)) throw new Error(`找不到 ${projectFile}`);
  if (!existsSync(shotsFile)) throw new Error(`找不到 ${shotsFile}`);
  const project = readJson(projectFile);
  const shots = readJson(shotsFile);
  if (!Array.isArray(shots)) throw new Error('shots.json 必须是数组');
  return { dir, project, shots };
}

/** 原子写：并发任务各自写回会互相覆盖，调用方串行化。 */
export function saveShots(dir, shots) {
  const file = join(dir, 'shots.json');
  writeFileSync(`${file}.tmp`, `${JSON.stringify(shots, null, 2)}\n`, 'utf8');
  renameSync(`${file}.tmp`, file);
}

/** 原子写项目配置（闸门状态就存在这里）。 */
export function saveProject(dir, project) {
  const file = join(dir, 'project.json');
  writeFileSync(`${file}.tmp`, `${JSON.stringify(project, null, 2)}\n`, 'utf8');
  renameSync(`${file}.tmp`, file);
}

export function sha256(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export const GATE_ORDER = ['script', 'style_lock', 'final'];
export const GATE_DEFAULT = { script: 'draft', style_lock: 'pending', final: 'pending' };

/**
 * 生效中的闸门状态：只有"声明 approved 且存在审批记录"才算通过。
 * 手改 project.json 把 gates 改成 approved 不会写 approvals，于是无效——
 * 这是防止 agent 用 edit 工具绕过闸门的唯一可靠办法。
 */
export function gatesOf(project) {
  const declared = { ...GATE_DEFAULT, ...(project.gates ?? {}) };
  const recorded = new Set((project.approvals ?? []).map((a) => a.gate));
  const effective = {};
  for (const [name, value] of Object.entries(declared)) {
    effective[name] = value === 'approved' && recorded.has(name) ? 'approved' : value === 'approved' ? 'pending' : value;
  }
  return effective;
}

/** 声明为 approved 但没有审批记录的闸门（手改 JSON 的痕迹）。 */
export function unbackedGates(project) {
  const declared = { ...GATE_DEFAULT, ...(project.gates ?? {}) };
  const recorded = new Set((project.approvals ?? []).map((a) => a.gate));
  return Object.entries(declared).filter(([name, value]) => value === 'approved' && !recorded.has(name)).map(([name]) => name);
}

/**
 * 闸门要求：explore 只要脚本；final/hero 还要风格锁定。
 * 但"第一镜"是例外——它就是用来产生风格锁定的素材，要求它先有 style_lock 会死锁。
 */
export function requiredGates(tier, { firstRender = false } = {}) {
  if (tier === 'explore') return ['script'];
  return firstRender ? ['script'] : ['script', 'style_lock'];
}

export function blockedGates(project, tier, options = {}) {
  const gates = gatesOf(project);
  return requiredGates(tier, options).filter((name) => gates[name] !== 'approved');
}

export function tierConfig(project, tier, provider = 'local') {
  const t = project.tiers?.[tier];
  if (!t) throw new Error(`project.json 未定义 tiers.${tier}（可选：${Object.keys(project.tiers ?? DEFAULT_TIERS).join(' / ')}）`);
  if (provider === 'local' && t.resolution !== '768P') {
    throw new Error(`tiers.${tier}.resolution=${t.resolution}：本地开源版只能 768P（2K 需平台 Regenerate-2K）`);
  }
  return t;
}

/**
 * shot（剧本层，只有意图） + project + tier → 规范请求（provider 无关）。
 * 规范层不带 content[]/conditions[]，那两套在 request.mjs 翻译。
 */
export function buildShot(shot, project, tier, { provider = 'local' } = {}) {
  const base = shot.payload ?? {};
  const t = tierConfig(project, tier, provider);

  const canonical = {
    prompt: base.prompt ?? shot.intent,
    duration: base.duration ?? shot.duration ?? 5,
    aspectRatio: base.aspectRatio ?? project.ratio,
    resolution: t.resolution,
    model: t.model,
    keyframes: base.keyframes ?? shot.keyframes,
    references: base.references ?? shot.references ?? [],
    generateAudio: base.generateAudio,
    seed: base.seed ?? shot.seed,
    steps: base.steps,
  };

  // 纯首尾帧（fl2va）由素材定比例；一旦还有 reference 素材（ref2va），auto 会回落 16:9，必须显式
  const hasRefs = (canonical.references ?? []).length > 0;
  if (!hasRefs && (canonical.keyframes?.first || canonical.keyframes?.last)) canonical.aspectRatio = 'auto';

  validateShot(canonical, { where: shot.shot_id, provider });
  return canonical;
}
