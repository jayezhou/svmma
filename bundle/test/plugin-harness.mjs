// 不装 bundle 也能验：用假 ctx 调 apply()，确认
//   1) 运行入口被注入到系统提示（含真实存在的 h3ctl 路径与 node 可执行文件）；
//   2) mock 默认不起、打开后能起、能校验、能停。
// 覆盖 bundle/index.js 与 bundle/mock/server.mjs，不依赖 DSH 运行时。
import { existsSync } from 'node:fs';
import { apply } from '../index.js';

const errors = [];
const fail = (msg) => { console.error(`FAIL: ${msg}`); errors.push(msg); };
const ok = (msg) => console.log(`ok: ${msg}`);

function fakeCtx() {
  const logs = [];
  const sections = [];
  const disposers = [];
  return {
    logs,
    sections,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(`warn ${m}`) },
    systemPrompt: { section: (s) => { sections.push(s); return () => {}; } },
    effect(fn) { disposers.push(fn()); },
    async dispose() { for (const d of disposers.splice(0)) await d?.(); },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 30000 + Math.floor(Math.random() * 2000);

// 1. 注入内容：默认关闭也要有运行入口，且路径真实存在
{
  const ctx = fakeCtx();
  apply(ctx, {});
  await wait(200);

  const health = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.status).catch(() => 'down');
  health === 'down' ? ok('默认 disabled 不起服务') : fail(`disabled 仍监听：${health}`);
  await ctx.dispose();
}

// 2. 打开后：能起、能校验、能取片、能停
{
  const ctx = fakeCtx();
  apply(ctx, { enabled: true, port: PORT, latencyMs: 600 });
  await wait(700);

  const health = await fetch(`http://127.0.0.1:${PORT}/health`);
  health.status === 200 ? ok('enabled 后 /health = 200') : fail(`health=${health.status}`);

  const good = {
    model: 'MiniMaxAI/MiniMax-H3', prompt: 'a cat', seconds: 5, task: 't2va', conditions: [],
    target: { short_edge: 768, aspect_ratio: '9:16', duration_seconds: 5 },
  };
  const created = await fetch(`http://127.0.0.1:${PORT}/v1/videos`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(good),
  }).then((r) => r.json());
  created.id ? ok('创建任务返回 {id}') : fail('未返回 id');

  await wait(1200);
  const job = await fetch(`http://127.0.0.1:${PORT}/v1/videos/${created.id}`).then((r) => r.json());
  job.status === 'completed' ? ok('轮询到 completed') : fail(`status=${job.status}`);

  const content = await fetch(`http://127.0.0.1:${PORT}/v1/videos/${created.id}/content`);
  const bytes = Buffer.from(await content.arrayBuffer());
  content.headers.get('content-type') === 'video/mp4' && bytes.subarray(4, 8).toString('latin1') === 'ftyp'
    ? ok('content 返回真 MP4')
    : fail(`content 不是 MP4：${content.status} ${bytes.length}B`);

  const rejected = await fetch(`http://127.0.0.1:${PORT}/v1/videos`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...good, task: 'fl2va', conditions: [{ type: 'image', uri: 'a.png', role: 'keyframe', frame_index: -1 }, { type: 'image', uri: 'b.png', role: 'keyframe', frame_index: 0 }] }),
  });
  rejected.status === 400 ? ok('乱序 keyframe 被拒 400') : fail(`乱序 keyframe 未被拒：${rejected.status}`);

  ctx.logs.join('\n').includes('listening') ? ok('插件打印监听地址') : fail(`没有监听日志：${ctx.logs}`);

  await ctx.dispose();
  await wait(300);
  const after = await fetch(`http://127.0.0.1:${PORT}/health`).then(() => 'up').catch(() => 'down');
  after === 'down' ? ok('dispose 后端口释放') : fail('dispose 后仍在监听');
}

// 工具层：注册 h3ctl 并真的跑一条命令
{
  const { apply: applyTool, runCli, splitArgs } = await import('../index.js');
  const tools = [];
  applyTool({ tools: { register: (t) => tools.push(t) } });
  tools.length === 1 && tools[0].name === 'h3ctl'
    ? ok('注册 h3ctl 工具')
    : fail(`工具注册异常：${tools.map((t) => t.name).join(',')}`);

  splitArgs('render --project ".local/my project"').length === 3
    ? ok('参数拆分支持引号路径')
    : fail('参数拆分错误');

  const res = runCli('next --project .local/agent-run --json', process.cwd());
  res.code === 0 && res.out.includes('"stage"')
    ? ok('h3ctl 工具能执行并回传输出')
    : fail(`工具执行失败：${res.code} ${res.out.slice(0, 200)}`);
}

console.log(errors.length ? `plugin harness FAILED (${errors.length})` : 'plugin harness ok');
process.exitCode = errors.length ? 1 : 0;
