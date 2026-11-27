// sv-studio：把 h3ctl 注册成工具（agent 不需要知道 node 在哪、也不依赖 PATH），
// 可选起停一个契约忠实的 H3 mock。所有注册都包在 try/catch 里：
// 这一行挂着就开始工作，出错只记日志，绝不让 preset 或启动过程跟着失败。
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

let defineTool = (definition) => definition;
try {
  const mod = await import('@deepseek-ai/dsh-tools');
  if (typeof mod.defineTool === 'function') defineTool = mod.defineTool;
} catch { /* 解析不到就退回恒等 */ }
export const H3CTL = join(HERE, 'bin', 'h3ctl.mjs');

export const name = 'sv-studio';
export const inject = ['tools'];

function log(ctx, level, message) {
  try {
    const logger = typeof ctx.logger === 'function' ? ctx.logger('sv-studio') : ctx.logger;
    if (logger && typeof logger[level] === 'function') logger[level](message);
    else console.log(`[sv-studio] ${message}`);
  } catch { /* 日志失败不影响功能 */ }
}

/** 把 "render --project x --tier final" 拆成 argv，支持引号。 */
export function splitArgs(command) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of String(command)) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** 用文件描述符收集输出：沙箱里管道会 EPERM，文件不会。 */
export function runCli(command, cwd) {
  const args = splitArgs(command);
  const logFile = join(tmpdir(), `svmma-${process.pid}-${Date.now()}.log`);
  const fd = openSync(logFile, 'w');
  const res = spawnSync(process.execPath, [H3CTL, ...args], { cwd: cwd ?? process.cwd(), stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const out = readFileSync(logFile, 'utf8');
  rmSync(logFile, { force: true });
  return { code: res.status ?? 1, out };
}

function sessionCwd(exec) {
  return exec?.agent?.session?.cwd ?? exec?.agent?.cwd ?? process.cwd();
}

/**
 * 注册 h3ctl 工具。schema 保持最小：参数用普通对象，输出只声明 text 渲染，
 * 这样即使某个 DSH 版本对 schema 校验更严，也不会在注册时抛错。
 */
function registerTool(ctx) {
  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools'], (inner) => {
        try { registerTool(inner); } catch (err) { log(inner, 'warn', `h3ctl tool registration failed (late): ${err.message}`); }
      });
      return;
    }
    log(ctx, 'warn', 'no tool registry here; h3ctl tool not registered');
    return;
  }
  ctx.tools.register(defineTool({
    name: 'h3ctl',
    description: 'Run the svmma video CLI. Pass one command line, e.g. "next --project .local/demo --json" or "render --project .local/demo --tier final". Use it for every pipeline step instead of shelling out: it finds its own runtime.',
    parameters: {
      command: { type: 'string', required: true, description: 'CLI arguments without the program name, e.g. "validate --project .local/demo".' },
      cwd: { type: 'string', description: 'Working directory; relative --project values resolve against it. Defaults to this session working directory.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['exit_code', 'output'],
        properties: {
          exit_code: { type: 'integer', required: true },
          output: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.output }],
    },
    execute(args, exec) {
      const result = runCli(args.command, args.cwd ?? sessionCwd(exec));
      const trimmed = result.out.length > 12000 ? `${result.out.slice(0, 12000)}\n…(truncated)` : result.out;
      return Promise.resolve({ exit_code: result.code, output: trimmed });
    },
  }));
}

function ensurePath() {
  try {
    const bin = join(HERE, 'bin');
    const cur = process.env.PATH ?? '';
    if (!cur.toLowerCase().split(';').includes(bin.toLowerCase())) process.env.PATH = `${bin};${cur}`;
  } catch { /* 改不动就算了 */ }
}

/**
 * 把 h3ctl 的绝对路径注册成 DSH_* 变量：每次模型 shell 调用都会注入，
 * 不需要改系统 PATH，也不依赖 agent 自己去找脚本。
 */
function registerShellEnv(ctx) {
  const shellEnv = typeof ctx.get === 'function' ? ctx.get('shellEnv') : undefined;
  if (!shellEnv || typeof shellEnv.register !== 'function') {
    log(ctx, 'warn', 'shellEnv registry unavailable; DSH_H3CTL not published');
    return;
  }
  shellEnv.register({
    name: 'svmma',
    variables: {
      DSH_H3CTL: { description: 'Absolute path to the svmma h3ctl CLI (run it with $DSH_NODE_EXECUTABLE).' },
      DSH_SVMMA_BIN: { description: 'Directory holding the h3ctl shim; use DSH_SVMMA_BIN\\h3ctl.cmd when DSH_NODE_EXECUTABLE is empty.' },
    },
    resolve: () => ({ DSH_H3CTL: H3CTL, DSH_SVMMA_BIN: join(HERE, 'bin') }),
  });
}

export function apply(ctx, config = {}) {
  ensurePath();
  try {
    registerShellEnv(ctx);
  } catch (err) {
    log(ctx, 'warn', `shell env registration failed: ${err.message}`);
  }
  try {
    registerTool(ctx);
  } catch (err) {
    log(ctx, 'warn', `h3ctl tool registration failed: ${err.message}`);
  }

  if (config.enabled !== true) return;

  import('./mock/server.mjs').then(({ startMockServer }) => {
    const options = {
      port: Number(config.port ?? 30010),
      latencyMs: Number(config.latencyMs ?? 4000),
      failRate: Number(config.failRate ?? 0),
      warmupMs: Number(config.warmupMs ?? 0),
      host: String(config.host ?? '127.0.0.1'),
      ...(config.fixture ? { fixture: String(config.fixture) } : {}),
    };

    ctx.effect(() => {
      let handle = null;
      let disposed = false;
      startMockServer(options)
        .then((server) => {
          if (disposed) { server.close(); return; }
          handle = server;
          log(ctx, 'info', `mock listening on ${server.url} (latency=${options.latencyMs}ms fail=${options.failRate})`);
          log(ctx, 'info', `把 h3ctl 指向它：H3_PROVIDER=local H3_LOCAL_BASE_URL=${server.url}`);
        })
        .catch((err) => log(ctx, 'warn', `mock failed to start on ${options.host}:${options.port}: ${err.message}`));
      return () => { disposed = true; handle?.close(); handle = null; };
    });
  }).catch((err) => log(ctx, 'warn', `mock module load failed: ${err.message}`));
}
