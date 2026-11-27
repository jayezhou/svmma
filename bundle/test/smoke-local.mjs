// 端到端冒烟：起 mock → 渲染 → 抽帧 → 接链 → 时间线 → 成片。
// 不需要 GPU、不需要云端 key；输出重定向到文件描述符，绕开沙箱对管道的限制。
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NODE = process.execPath;
const PORT = 30000 + Math.floor(Math.random() * 2000);
const PROJECT = '.local/_smoke';

const fail = (msg) => { console.error(`FAIL: ${msg}`); process.exitCode = 1; };
const ok = (msg) => console.log(`ok: ${msg}`);

function run(args, env) {
  const log = `.smoke-${Math.random().toString(36).slice(2)}.log`;
  const fd = openSync(log, 'w');
  const res = spawnSync(NODE, ['bundle/bin/h3ctl.mjs', ...args], { stdio: ['ignore', fd, fd], env: { ...process.env, ...env } });
  closeSync(fd);
  const out = readFileSync(log, 'utf8');
  rmSync(log, { force: true });
  return { code: res.status, out };
}

rmSync(PROJECT, { recursive: true, force: true });
mkdirSync(PROJECT, { recursive: true });
writeFileSync(join(PROJECT, 'project.json'), JSON.stringify({
  slug: 'smoke', platform: 'douyin', ratio: '9:16', target_sec: 10,
  tiers: { explore: { model: 'MiniMax-H3', resolution: '768P' }, final: { model: 'MiniMax-H3', resolution: '768P' } },
  budget: { cap_gpu_minutes: 10, max_takes_per_shot: 2 },
  gates: { script: 'approved', style_lock: 'approved', final: 'pending' },
}, null, 2));
writeFileSync(join(PROJECT, 'shots.json'), JSON.stringify([
  { shot_id: 'shot-01', beat: '钩子', intent: 'A cat on a windowsill, morning light, [static]', duration: 5, takes: [] },
  { shot_id: 'shot-02', beat: '落点', intent: 'Close-up of a ceramic cup steaming, warm light, [slow push in]', duration: 5, takes: [] },
], null, 2));

const mock = spawn(NODE, ['bundle/bin/mock.mjs'], {
  env: { ...process.env, MOCK_PORT: String(PORT), MOCK_LATENCY_MS: '900', MOCK_WARMUP_MS: '0' },
  stdio: 'ignore',
});

const env = { H3_PROVIDER: 'local', H3_LOCAL_BASE_URL: `http://127.0.0.1:${PORT}`, H3_POLL_MS: '300', H3_TIMEOUT_MS: '30000' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  await wait(600);

  // 闸门必须由 gate 命令批准（手改 gates 不算数），所以这里先正式批两次
  run(['gate', '--project', PROJECT, '--name', 'script', '--approve', '--by', 'human:tester'], env);
  run(['gate', '--project', PROJECT, '--name', 'style_lock', '--approve', '--by', 'human:tester'], env);

  const health = run(['health'], env);
  health.code === 0 ? ok('health') : fail(`health: ${health.out}`);

  const plan = run(['plan', '--project', PROJECT, '--tier', 'explore'], env);
  plan.out.includes('124 / 5.167s') ? ok('plan 显示帧网格') : fail(`plan 未显示帧网格：${plan.out}`);
  plan.out.includes('"task": "t2va"') ? ok('plan 预览本地 schema') : fail('plan 未输出本地 schema');

  const render = run(['render', '--project', PROJECT, '--tier', 'explore'], env);
  render.code === 0 ? ok('render') : fail(`render 退出 ${render.code}: ${render.out}`);

  const out = join(PROJECT, 'renders', 'shot-01', 'take-1.mp4');
  if (!existsSync(out)) fail('没有产出 mp4');
  else readFileSync(out).subarray(4, 12).toString('latin1').includes('ftyp') ? ok('产出是 MP4') : fail('产出不是 MP4');

  const shots = JSON.parse(readFileSync(join(PROJECT, 'shots.json'), 'utf8'));
  shots[0].takes?.[0]?.status === 'succeeded' ? ok('shots.json 回写 take') : fail('shots.json 没回写');

  const ledger = readFileSync(join(PROJECT, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  ledger.some((e) => e.status === 'succeeded' && e.gpu_seconds >= 0) ? ok('ledger 记录 GPU 秒') : fail('ledger 缺 gpu_seconds');

  const again = run(['render', '--project', PROJECT, '--tier', 'explore'], env);
  again.out.includes('没有待渲染') ? ok('幂等：同请求不重复提交') : fail(`重复提交未被拦住：${again.out}`);

  // 抽帧
  const frames = run(['frames', '--project', PROJECT], env);
  const sheet = join(PROJECT, 'qa', 'frames', 'shot-01-take-1.jpg');
  frames.code === 0 && existsSync(sheet) ? ok('frames 生成 contact sheet') : fail(`frames 失败：${frames.out}`);

  // 接链：shot-01 末帧 → shot-02 首帧
  run(['select', '--project', PROJECT, '--shot', 'shot-01', '--take', '1'], env);
  run(['select', '--project', PROJECT, '--shot', 'shot-02', '--take', '1'], env);
  const chain = run(['chain', '--project', PROJECT], env);
  const chained = JSON.parse(readFileSync(join(PROJECT, 'shots.json'), 'utf8'));
  const first = chained[1].payload?.keyframes?.first;
  chain.code === 0 && first?.startsWith('file://') && existsSync(join(PROJECT, 'keyframes', 'shot-01-last.png'))
    ? ok('chain 把末帧接成下一镜首帧')
    : fail(`chain 失败：${chain.out}`);

  // 确定性交付：cut 自己按 qa pass 选片、接链、裁尾、出片
  writeFileSync(join(PROJECT, 'qa', 'shot-01.json'), JSON.stringify({ shot_id: 'shot-01', take: 1, overall: 'pass', fix: '' }));
  writeFileSync(join(PROJECT, 'qa', 'shot-02.json'), JSON.stringify({ shot_id: 'shot-02', take: 1, overall: 'pass', fix: '' }));
  const blockedCut = run(['cut', '--project', PROJECT], env);
  blockedCut.code === 1 && /逐字节相同/.test(blockedCut.out)
    ? ok('cut 拦住同素材拼接（mock 三镜同源）')
    : fail(`同素材未被拦住：${blockedCut.code} ${blockedCut.out}`);

  const cut = run(['cut', '--project', PROJECT, '--allow-duplicates'], env);
  const master = join(PROJECT, 'out', 'master.mp4');
  if (cut.code !== 0 || !existsSync(master)) fail(`cut 失败：${cut.out}`);
  else {
    const { probe } = await import('../lib/ffmpeg.mjs');
    const info = probe(master);
    Math.abs(info.duration - 10) < 0.25 ? ok(`cut 出片 10s（实际 ${info.duration}s）`) : fail(`成片时长 ${info.duration}s，期望 10s`);
    info.hasAudio ? ok('成片带音轨') : fail('成片无音轨');
  }

  // 复现凭据
  const manifest = run(['manifest', '--project', PROJECT], env);
  const mf = JSON.parse(readFileSync(join(PROJECT, 'manifest.json'), 'utf8'));
  manifest.code === 0 && mf.master?.sha256?.length === 64 && mf.takes.length === 2
    ? ok(`manifest 记录 ${mf.takes.length} 个 take + 成片哈希`)
    : fail(`manifest 不完整：${manifest.out}`);

  // payload 存档 + 重放（dry-run 不花钱）
  const payloadFile = join(PROJECT, 'payloads', 'shot-01-take-1.json');
  const replay = run(['reproduce', '--project', PROJECT, '--shot', 'shot-01', '--take', '1', '--dry-run'], env);
  existsSync(payloadFile) && replay.code === 0 && replay.out.includes('seed=1101')
    ? ok('payload 存档可逐字节重放')
    : fail(`重放失败：${replay.out}`);

  // 剧本闸门：还没有 take 时 review 必须给出文字镜头表，而不是报错
  const scriptDir = `${PROJECT}-script`;
  mkdirSync(scriptDir, { recursive: true });
  writeFileSync(join(scriptDir, 'project.json'), JSON.stringify({ slug: 's', ratio: '9:16', tiers: { final: { model: 'MiniMax-H3', resolution: '768P' } }, budget: { cap_gpu_minutes: 5 }, gates: { script: 'draft' } }));
  writeFileSync(join(scriptDir, 'shots.json'), JSON.stringify([
    { shot_id: 'shot-01', beat: '钩子', intent: 'a cat on a windowsill', duration: 5, takes: [] },
    { shot_id: 'shot-02', beat: '落点', intent: 'a cup of tea', duration: 5, takes: [] },
  ]));
  const scriptPkt = run(['review', '--project', scriptDir], { ...env, H3_PROVIDER: 'local' });
  scriptPkt.code === 0 && scriptPkt.out.includes('| # | 镜号 | 节拍 | 秒 |')
    ? ok('剧本闸门给出文字镜头表')
    : fail(`剧本闸门没有物料：${scriptPkt.out.slice(0, 200)}`);
  rmSync(scriptDir, { recursive: true, force: true });

  // 审片包：一张长图 + 一页数字
  const review = run(['review', '--project', PROJECT], env);
  const reviewSheet = join(PROJECT, 'review', 'storyboard.jpg');
  const packet = join(PROJECT, 'review', 'packet.md');
  review.code === 0 && existsSync(reviewSheet) && existsSync(packet) && readFileSync(packet, 'utf8').includes('总时长')
    ? ok('review 生成 storyboard + packet')
    : fail(`review 失败：${review.out}`);

  // 具名审批要落到 approvals
  run(['gate', '--project', PROJECT, '--name', 'script', '--status', 'draft'], env);
  run(['gate', '--project', PROJECT, '--name', 'script', '--approve', '--by', 'human:tester'], env);
  const approved = JSON.parse(readFileSync(join(PROJECT, 'project.json'), 'utf8'));
  (approved.approvals ?? []).some((a) => a.gate === 'script' && a.by === 'human:tester' && a.at)
    ? ok('具名审批写入 approvals')
    : fail('审批链没记录');

  // 参考资产表：dry-run 不花钱
  const sheetDry = run(['sheet', '--project', PROJECT, '--type', 'product', '--prompt', 'a bottle', '--dry-run'], env);
  sheetDry.code === 0 && sheetDry.out.includes('/v1/images/generations')
    ? ok('sheet --dry-run 预览图像请求')
    : fail(`sheet 失败：${sheetDry.out}`);

  // 状态机：给出下一步，且不写任何东西
  const next = run(['next', '--project', PROJECT, '--json'], env);
  let step = null;
  try { step = JSON.parse(next.out.slice(next.out.indexOf('{'))); } catch { step = null; }
  next.code === 0 && step?.stage
    ? ok(`next 给出下一步：${step.stage}`)
    : fail(`next 失败：${next.out}`);

  // 契约校验：合法项目应通过
  const valid = run(['validate', '--project', PROJECT], env);
  valid.code === 0 ? ok('validate 通过合法项目') : fail(`validate 误报：${valid.out}`);

  // 第一镜豁免 style_lock，但只要有 take 就必须先批
  const probeDir = `${PROJECT}-probe`;
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, 'project.json'), JSON.stringify({ slug: 'probe', ratio: '9:16', tiers: { final: { model: 'MiniMax-H3', resolution: '768P' } }, budget: { cap_gpu_minutes: 5 }, gates: { script: 'approved', style_lock: 'pending' } }));
  writeFileSync(join(probeDir, 'shots.json'), JSON.stringify([{ shot_id: 'shot-01', intent: 'a cat', duration: 5, takes: [] }]));
  run(['gate', '--project', probeDir, '--name', 'script', '--approve', '--by', 'human:tester'], env);
  const probeFirst = run(['render', '--project', probeDir, '--tier', 'final', '--dry-run'], env);
  probeFirst.code === 0 && /第一次渲染/.test(probeFirst.out) ? ok('第一镜豁免 style_lock') : fail(`第一镜被误拦：${probeFirst.out}`);
  writeFileSync(join(probeDir, 'shots.json'), JSON.stringify([{ shot_id: 'shot-01', intent: 'a cat', duration: 5, takes: [{ take: 1, tier: 'final', status: 'succeeded', file: 'renders/shot-01/take-1.mp4' }] }]));
  const probeSecond = run(['render', '--project', probeDir, '--tier', 'final', '--dry-run'], env);
  probeSecond.code === 2 ? ok('有 take 后 style_lock 恢复生效') : fail(`闸门没恢复：${probeSecond.code} ${probeSecond.out}`);
  rmSync(probeDir, { recursive: true, force: true });

  // 闸门：把 script 退回 draft，final 档必须被拒
  run(['gate', '--project', PROJECT, '--name', 'script', '--status', 'draft'], env);
  const blocked = run(['render', '--project', PROJECT, '--tier', 'final', '--dry-run'], env);
  blocked.code === 2 && /闸门未通过/.test(blocked.out) ? ok('闸门拦住未审批的渲染') : fail(`闸门未拦住：${blocked.code} ${blocked.out}`);
  run(['gate', '--project', PROJECT, '--name', 'script', '--approve'], env);

  // 反绕过：手改 project.json 的 gates 但没有 approvals，必须仍被拒
  const forgedDir = `${PROJECT}-forged`;
  mkdirSync(forgedDir, { recursive: true });
  writeFileSync(join(forgedDir, 'project.json'), JSON.stringify({ slug: 'f', ratio: '9:16', tiers: { final: { model: 'MiniMax-H3', resolution: '768P' } }, budget: { cap_gpu_minutes: 5 }, gates: { script: 'approved', style_lock: 'approved' } }));
  writeFileSync(join(forgedDir, 'shots.json'), JSON.stringify([{ shot_id: 'shot-01', intent: 'a cat', duration: 5, takes: [] }]));
  const forged = run(['render', '--project', forgedDir, '--tier', 'final', '--dry-run'], env);
  forged.code === 2 && /没有审批记录/.test(forged.out)
    ? ok('手改 gates 不算数（无审批记录）')
    : fail(`反绕过失效：${forged.code} ${forged.out.slice(0, 160)}`);
  rmSync(forgedDir, { recursive: true, force: true });

  // 本地 2K 必须被拒
  const badProj = `${PROJECT}-2k`;
  rmSync(badProj, { recursive: true, force: true });
  mkdirSync(badProj, { recursive: true });
  writeFileSync(join(badProj, 'project.json'), JSON.stringify({ slug: 'x', ratio: '9:16', tiers: { hero: { model: 'MiniMax-H3', resolution: '2K' } }, budget: { cap_gpu_minutes: 5 } }));
  writeFileSync(join(badProj, 'shots.json'), JSON.stringify([{ shot_id: 's1', intent: 'x', duration: 5, takes: [] }]));
  const twoK = run(['plan', '--project', badProj, '--tier', 'hero'], env);
  twoK.code !== 0 && /只能 768P/.test(twoK.out) ? ok('本地 2K 被拒') : fail(`本地 2K 未被拒：${twoK.out}`);
  rmSync(badProj, { recursive: true, force: true });
} finally {
  mock.kill();
  await wait(200);
  rmSync(PROJECT, { recursive: true, force: true });
}

console.log(process.exitCode ? 'smoke FAILED' : 'smoke ok');
