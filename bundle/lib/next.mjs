// 状态机：把"下一步该谁做什么"从提示词里拿出来，变成可读、可测、与模型无关的计算。
// 只读：不写文件、不渲染、不花钱。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildShot, gatesOf, readJson } from './project.mjs';

const CLOSE = (dir) => `h3ctl`; // 仅用于拼提示词，不决定实际执行方式

const STAGES = [
  'script', 'payload', 'validate', 'gate:script', 'render',
  'gate:style_lock', 'qa', 'revise', 'blocked', 'review', 'gate:final', 'cut', 'done',
];

/**
 * @param dir 项目目录
 * @param opts { from?: string } 允许人工跳过前面的阶段
 * @returns {{ stage: string, headline: string, do: string[], tool?: string, prompt?: string, blocked?: string[] }}
 */
export function computeNext(dir, opts = {}) {
  const shotsFile = join(dir, 'shots.json');
  const projectFile = join(dir, 'project.json');
  if (!existsSync(projectFile)) {
    return {
      stage: 'init',
      headline: `${dir} 还不是一个项目（没有 project.json）`,
      do: [`h3ctl init --slug <名字> --dir ${dir}`],
      notes: '建好骨架再回到 h3ctl next。别自己手写 project.json。',
    };
  }

  const project = readJson(projectFile);
  const gates = gatesOf(project);
  const shots = existsSync(shotsFile) ? readJson(shotsFile) : [];
  const from = opts.from ? String(opts.from) : null;
  const skip = (stage) => {
    if (!from) return false;
    const want = STAGES.indexOf(from);
    return want >= 0 && STAGES.indexOf(stage) < want;
  };

  // 1) 剧本
  if (!skip('script') && shots.length === 0) {
    return {
      stage: 'script',
      headline: shots.length === 0 && !existsSync(shotsFile) ? '还没有镜头表' : '镜头表是空的',
      do: ['派编剧写 script.md 与 shots.json 骨架', '写完回到本命令'],
      tool: 'subagent_writer',
      prompt: `为 ${dir} 写这条片子的剧本与分镜骨架。\n输出：script.md（钩子、字节拍、CTA）与 shots.json（只含 shot_id/beat/intent/duration/takes）。\n约束：时长 4–15 的整数；30s 约 5–7 镜；前 3 秒必须有留人的理由。写完报告镜数与总时长，不要写 payload。`,
    };
  }

  // 2) payload
  const needPayload = shots.filter((s) => !s.payload?.prompt);
  if (!skip('payload') && needPayload.length > 0) {
    return {
      stage: 'payload',
      headline: `${needPayload.length}/${shots.length} 个镜头还没有 payload`,
      do: [`派导演补齐这些镜头的 payload：${needPayload.map((s) => s.shot_id).join(', ')}`, '然后跑 h3ctl validate'],
      tool: 'subagent_director',
      prompt: `为 ${dir} 的 ${needPayload.length} 个镜头写 payload：prompt（一句描述，结尾恰好一个运镜标签）、duration、必要时 keyframes/references。\n不要改 shot_id 或顺序。写完运行 h3ctl validate --project ${dir} 直到 0 错误。`,
    };
  }

  // 3) 契约校验
  if (!skip('validate')) {
    const problems = [];
    for (const shot of shots) {
      try {
        buildShot(shot, project, 'final', { provider: (process.env.H3_PROVIDER ?? 'cloud').toLowerCase() });
      } catch (err) {
        problems.push(err.message);
      }
    }
    if (problems.length > 0) {
      return {
        stage: 'validate',
        headline: `validate 有 ${problems.length} 个错误，先修再花 GPU`,
        do: [`h3ctl validate --project ${dir}`],
        tool: 'subagent_director',
        prompt: `这些镜头过不了契约校验，按报错逐条修，不要改无关字段：\n${problems.map((p) => `- ${p}`).join('\n')}`,
        blocked: problems,
      };
    }
  }

  // 4) 脚本闸门
  if (!skip('gate:script') && gates.script !== 'approved') {
    return {
      stage: 'gate:script',
      headline: '镜头表需要人批（script 闸门）',
      do: [
        `h3ctl sheet --project ${dir} --type product --prompt "<从 style_bible 与第一镜 intent 提炼的形状/材质/光线>" --n 3`,
        `h3ctl review --project ${dir}   # 输出文字镜头表 + 已有方向图清单`,
        '把表贴进问题、把图 present 出来，再问结构过不过',
        '人确认后：h3ctl gate --project <dir> --name script --approve --by human:<名字>',
      ],
      tool: 'ask_user_question',
      prompt: '把 review 打印的镜头表**原样贴进问题里**，并用 present 把关键帧一起发出来——文字判断结构，图判断方向。只给路径等于让人盲批。不要自己批。',
    };
  }

  // 5) 渲染（首镜做风格锁定，其余等 style_lock 批准）
  const noTake = shots.filter((s) => (s.takes ?? []).filter((t) => t.status === 'succeeded').length === 0);
  if (!skip('render') && noTake.length > 0) {
    if (noTake.length === shots.length) {
      return {
        stage: 'render',
        headline: '还没有任何 take',
        do: [`h3ctl render --project ${dir} --tier final --only ${shots[0].shot_id}`],
        notes: '这一镜就是风格锁定的素材，所以不要求 style_lock（第一镜豁免）。渲完出 contact sheet 给人看，批了再渲其余。单卡部署，不要加 --concurrency。',
      };
    }
    if (gates.style_lock !== 'approved') {
      return {
        stage: 'gate:style_lock',
        headline: '已经渲了一镜，需要人先锁风格再渲其余',
        do: [
          `h3ctl frames --project ${dir} --shot ${shots.find((s) => (s.takes ?? []).some((t) => t.status === 'succeeded'))?.shot_id}`,
          'h3ctl review --project <dir>',
          '人确认后：h3ctl gate --project <dir> --name style_lock --approve --by human:<名字>',
        ],
        tool: 'ask_user_question',
        prompt: '把这一镜的 contact sheet / storyboard 给人看，问"风格就这样定吗"。不要自己批。',
      };
    }
    return {
      stage: 'render',
      headline: `${noTake.length} 个镜头还没有 take`,
      do: [`h3ctl render --project ${dir} --tier final --max-takes ${project.budget?.max_takes_per_shot ?? 2}`],
      notes: '单卡部署，不要加 --concurrency。',
    };
  }

  // 6) 质检
  const noQa = shots.filter((s) => !existsSync(join(dir, 'qa', `${s.shot_id}.json`)));
  if (!skip('qa') && noQa.length > 0) {
    return {
      stage: 'qa',
      headline: `${noQa.length} 个镜头没有质检记录`,
      do: ['h3ctl stats --project <dir>   # 黑屏/死帧/重复', 'h3ctl frames --project <dir>  # contact sheet', '每个镜头派一次质检，写 qa/<shot>.json'],
      tool: 'subagent_qa',
      prompt: `为 ${dir} 的 ${noQa.map((s) => s.shot_id).join(', ')} 写 qa/<shot>.json。先看 stats，再看 contact sheet；读不到图就标 unverified，不许编。`,
    };
  }

  // 7) 修订
  const verdicts = shots.map((s) => {
    const f = join(dir, 'qa', `${s.shot_id}.json`);
    return { shot: s, verdict: existsSync(f) ? readJson(f) : null };
  });
  const failing = verdicts.filter((v) => v.verdict && v.verdict.overall !== 'pass');
  const maxTakes = Number(project.budget?.max_takes_per_shot ?? 2);
  if (!skip('revise') && failing.length > 0) {
    const exhausted = failing.filter((v) => (v.shot.takes ?? []).length >= maxTakes);
    if (exhausted.length > 0) {
      return {
        stage: 'blocked',
        headline: `${exhausted.map((v) => v.shot.shot_id).join(', ')} 已用满 take 预算，质检仍不通过`,
        do: ['人决定：改剧本/改参考资产/接受当前版本，或提高 max_takes_per_shot'],
        blocked: exhausted.map((v) => `${v.shot.shot_id}: ${v.verdict.overall} — ${v.verdict.fix ?? '无 fix'}`),
      };
    }
    return {
      stage: 'revise',
      headline: `${failing.length} 个镜头需要修订（最多一轮）`,
      do: ['导演出：只应用 qa 给的唯一一条 fix', 'h3ctl validate', 'h3ctl render --only <shot>', '重新质检'],
      tool: 'subagent_director',
      prompt: `这些镜头要改，每条只应用 fix 里那一条改动：\n${failing.map((v) => `- ${v.shot.shot_id}: ${v.verdict.fix ?? '(无 fix，需要新 take 计划)'}`).join('\n')}`,
    };
  }

  // 8) 人审终片
  if (!skip('review') && gates.final !== 'approved') {
    return {
      stage: 'gate:final',
      headline: '可以出片了，但要人先看审片包',
      do: [`h3ctl review --project ${dir}`, '人确认后：h3ctl gate --project <dir> --name final --approve --by human:<名字>'],
      tool: 'ask_user_question',
      prompt: '把 review/storyboard.jpg 和数字给人看，问"这版可以交付吗"。不要自己批。',
    };
  }

  // 9) 交付
  if (!existsSync(join(dir, 'manifest.json'))) {
    return {
      stage: 'cut',
      headline: '闸门都过了，出片并记录哈希',
      do: [`h3ctl cut --project ${dir}`, `h3ctl manifest --project ${dir}`],
    };
  }

  return { stage: 'done', headline: '已交付', do: [`h3ctl status --project ${dir}`], notes: 'manifest.json 就是这一版的复现凭据。' };
}
