// 静态检查 bundle 的 patch：不解析完整 YAML，只守住会让安装静默失败的几件事。
// 用法：node tests/lint-bundle.mjs
import { readFileSync } from 'node:fs';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ?? join(dir, '..', 'cordis.patch.yml');
const text = readFileSync(file, 'utf8');
const errors = [];
const warnings = [];

if (text.includes('\t')) errors.push('文件包含 tab：YAML 不允许用 tab 缩进');

const lines = text.split('\n');
lines.forEach((line, i) => {
  const indent = line.length - line.trimStart().length;
  if (line.trim() && indent % 2 !== 0) errors.push(`第 ${i + 1} 行缩进 ${indent} 不是偶数：${line.trim().slice(0, 40)}`);
});

// preset 行：config 里必须有 id、name、description、plugins
const presets = [];
lines.forEach((line, i) => {
  const m = /^(\s*)- id: (preset-[\w-]+)$/.exec(line);
  if (!m) return;
  presets.push({ id: m[2], line: i + 1, indent: m[1].length });
});

const presetIds = [];
for (const preset of presets) {
  const body = text.slice(text.indexOf(`- id: ${preset.id}`));
  const cfg = body.slice(0, body.indexOf('\n    - id: preset-') > 0 ? body.indexOf('\n    - id: preset-') : body.length);
  if (!/^\s+id: sv-[\w-]+$/m.test(cfg)) errors.push(`${preset.id}: config 缺少声明式 id（sv-*）`);
  const declared = /^\s+id: (sv-[\w-]+)$/m.exec(cfg)?.[1];
  if (declared) presetIds.push(declared);
  if (!/^\s+name: .+$/m.test(cfg)) errors.push(`${preset.id}: 缺少 name`);
  if (!/^\s+description: .+$/m.test(cfg)) errors.push(`${preset.id}: 缺少 description`);
  if (!/^\s+plugins:$/m.test(cfg)) errors.push(`${preset.id}: 缺少 plugins 列表`);
  if (!/name: '@deepseek-ai\/dsh-persona'/.test(cfg)) warnings.push(`${preset.id}: 没有 persona，角色可能行为漂移`);
}

// allowedAgentPresets 里的每个名字都要真有对应 preset（按缩进界定块，别把后面的 - id 吃进来）
const allowed = [];
lines.forEach((line, i) => {
  const head = /^(\s*)allowedAgentPresets:\s*$/.exec(line);
  if (!head) return;
  const baseIndent = head[1].length;
  for (let j = i + 1; j < lines.length; j += 1) {
    const item = /^(\s+)- ([\w-]+)\s*$/.exec(lines[j]);
    if (!item || item[1].length <= baseIndent) break;
    allowed.push(item[2]);
  }
});
for (const name of new Set(allowed)) {
  if (!presetIds.includes(name)) errors.push(`allowedAgentPresets 引用了不存在的 preset: ${name}`);
}

// 角色 id 不能重复（Loader 行和 config id 都算）
const dupes = presetIds.filter((id, i) => presetIds.indexOf(id) !== i);
if (dupes.length) errors.push(`重复的 preset id: ${[...new Set(dupes)].join(', ')}`);

// 这个版本的坑：预设作用域里挂 tool-fs-search 会让整个预设无法组合，且没有任何诊断，
// 表现为"选择器里就是没有这个角色"。已用 9 个探针二分确认（2026-11-26）。
const presetBodies = text.split(/\n    - id: preset-/).slice(1);
presetBodies.forEach((body) => {
  const id = /^\w+/.exec(body)?.[0] ?? '?';
  if (body.includes('dsh-tool-fs-search')) {
    errors.push(`preset ${id} 挂载了 tool-fs-search：该插件在预设作用域里会让预设静默消失（已验证），改用 tool-fs`);
  }
  if (body.includes('dsh-workflow-ptc') || body.includes('dsh-tool-workflow')) {
    warnings.push(`preset ${id} 挂载了 workflow 工具，但 agent() 不支持 agent_preset，编排无法按角色分派`);
  }
});


// preset 里禁止子路径导出和本地包以外的东西：子路径在符号链接安装下解析不到，
// 而 preset 里任何一行激活失败都会让整个预设从选择器里静默消失（踩过两次）。
presetBodies.forEach((body) => {
  const id = /^\w+/.exec(body)?.[0] ?? '?';
  const names = [...body.matchAll(/name: '([^']+)'/g)].map((m) => m[1]);
  for (const n of names) {
    if (n.startsWith('@deepseek-ai/') || n === 'cordis:group' || n === '@local/svmma') continue;
    errors.push(`preset ${id} 挂了 ${n}：preset 里只允许 @deepseek-ai/*、cordis:group 和本包根导出 @local/svmma`);
  }
  if (/name: '@local\/svmma\/[^']+'/.test(body)) {
    errors.push(`preset ${id} 用了包内子路径导出：符号链接安装下解析不到，会让预设静默消失`);
  }
});


// YAML 块标量缩进：prefix: | 之后的内容必须比 key 更深，
// 否则块被截断、preset 配置作废、选择器里整个角色消失（踩过两次）。
lines.forEach((line, i) => {
  const m = /^(\s*)[\w-]+:\s*\|\s*$/.exec(line);
  if (!m) return;
  const keyIndent = m[1].length;
  for (let j = i + 1; j < lines.length; j++) {
    const body = lines[j];
    if (body.trim() === '') continue;
    const indent = body.length - body.trimStart().length;
    if (indent <= keyIndent) {
      // 低于块缩进的行如果本身是 YAML 结构（- 或 key: 或注释），只是正常结束块；
      // 否则就是被误插进来的正文，会让块截断、preset 静默消失。
      if (!/^\s*(-\s|[\w@'"]+:)/.test(body)) {
        errors.push(`第 ${j + 1} 行的块标量缩进 ${indent} 不大于第 ${i + 1} 行的 ${keyIndent}，且不像 YAML 结构：块被截断，preset 会静默消失`);
      }
      break;
    }
  }
});

if (!/Agent preset/.test(text)) warnings.push('缺少安装说明注释');

// workflow 脚本里引用的 preset 必须真实存在，否则运行到一半才炸
const workflowDir = join(dir, '..', 'workflows');
let workflowCount = 0;
if (existsSync(workflowDir)) {
  for (const name of readdirSync(workflowDir).filter((f) => f.endsWith('.js'))) {
    workflowCount += 1;
    const body = readFileSync(join(workflowDir, name), 'utf8');
    const used = [...body.matchAll(/agent_preset:\s*'([\w-]+)'/g)].map((m) => m[1]);
    for (const id of new Set(used)) {
      if (!presetIds.includes(id)) errors.push(`workflows/${name} 引用了不存在的 preset: ${id}`);
    }
    // 编排脚本没有文件/网络权限，出现这些调用说明写错了层
    for (const forbidden of ['readFileSync', 'writeFileSync', "from 'node:fs'", 'fetch(', 'setTimeout']) {
      if (body.includes(forbidden)) errors.push(`workflows/${name} 使用了不可用能力: ${forbidden}`);
    }
    // 顶部 return 与 await 都合法（脚本体按 async 函数体执行），所以用 AsyncFunction 校验而非 node --check
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      new AsyncFunction('agent', 'pipeline', 'parallel', 'phase', 'log', 'args', body);
    } catch (err) {
      errors.push(`workflows/${name} 语法错误: ${err.message}`);
    }
  }
}

for (const w of warnings) console.log(`warn: ${w}`);
for (const e of errors) console.error(`error: ${e}`);
console.log(`${presets.length} presets, ${presetIds.length} roles, ${workflowCount} workflows, ${errors.length} errors`);
process.exitCode = errors.length ? 1 : 0;
