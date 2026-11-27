// ffmpeg 封装 + 纯 JS 的 MP4 探测。
//
// 为什么不用 ffprobe：DSH 的沙箱禁止子进程经管道回传输出（spawn 的 stdio:'pipe' 报 EPERM），
// 所以探测改成解析 MP4 box；ffmpeg 编码只往文件写，用 stdio:'inherit' 即可。
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export function findTool(name) {
  const envPath = process.env[name.toUpperCase()];
  if (envPath && existsSync(envPath)) return envPath;
  const toolsDir = resolve(process.cwd(), 'tools');
  if (existsSync(toolsDir)) {
    for (const dir of readdirSync(toolsDir)) {
      for (const exe of [`${name}.exe`, name]) {
        const candidate = join(toolsDir, dir, 'bin', exe);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return name; // 交给 PATH
}

function ffmpegRun(args) {
  const ffmpeg = findTool('ffmpeg');
  const res = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'warning', '-y', ...args], { stdio: 'inherit' });
  if (res.error) throw new Error(`ffmpeg 启动失败：${res.error.message}`);
  if (res.status !== 0) throw new Error(`ffmpeg 退出码 ${res.status}`);
}

// ── 最小 MP4 解析：tkhd 尺寸 / mdhd 时长 / hdlr 类型 / stts 帧数 ──
export function probe(file) {
  const buf = readFileSync(file);
  const result = { width: 0, height: 0, duration: 0, hasAudio: false, fps: 0, frames: 0 };

  const boxAt = (offset) => {
    const size = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    return { size, type, payload: offset + 8, end: offset + size };
  };

  const walk = (start, end, onBox) => {
    let offset = start;
    while (offset + 8 <= end) {
      const box = boxAt(offset);
      if (box.size < 8) break;
      onBox(box);
      offset = box.end;
    }
  };

  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf']);
  const find = (start, end, type) => {
    let found = null;
    const visit = (from, to, depth) => {
      if (depth > 6 || found) return;
      walk(from, to, (box) => {
        if (found) return;
        if (box.type === type) { found = box; return; }
        if (CONTAINERS.has(box.type)) visit(box.payload, box.end, depth + 1);
      });
    };
    visit(start, end, 0);
    return found;
  };

  const moov = find(0, buf.length, 'moov');
  if (!moov) throw new Error(`${file}: 找不到 moov（不是有效 MP4）`);

  walk(moov.payload, moov.end, (trak) => {
    if (trak.type !== 'trak') return;
    const tkhd = find(trak.payload, trak.end, 'tkhd');
    const mdia = find(trak.payload, trak.end, 'mdia');
    if (!mdia) return;
    const hdlr = find(mdia.payload, mdia.end, 'hdlr');
    const handler = hdlr ? buf.toString('latin1', hdlr.payload + 8, hdlr.payload + 12) : '';
    const mdhd = find(mdia.payload, mdia.end, 'mdhd');

    if (handler === 'vide') {
      if (tkhd) {
        result.width = buf.readUInt32BE(tkhd.end - 8) / 65536;
        result.height = buf.readUInt32BE(tkhd.end - 4) / 65536;
      }
      if (mdhd) {
        const version = buf[mdhd.payload];
        const timescale = buf.readUInt32BE(mdhd.payload + (version === 1 ? 20 : 12));
        const duration = version === 1
          ? Number(buf.readBigUInt64BE(mdhd.payload + 24))
          : buf.readUInt32BE(mdhd.payload + 16);
        result.duration = duration / timescale;

        const stts = find(mdia.payload, mdia.end, 'stts');
        if (stts) {
          const count = buf.readUInt32BE(stts.payload + 4);
          let frames = 0;
          for (let i = 0; i < count; i += 1) frames += buf.readUInt32BE(stts.payload + 8 + i * 8);
          result.frames = frames;
          if (result.duration > 0) result.fps = Number((frames / result.duration).toFixed(2));
        }
      }
    }
    if (handler === 'soun') result.hasAudio = true;
  });

  if (!result.width) throw new Error(`${file}: 没有视频轨`);
  return result;
}

/** 抽 N 帧拼成 contact sheet（质检的唯一输入）。 */
export function contactSheet(file, out, { frames = 6, cols = 3, width = 384 } = {}) {
  const { duration } = probe(file);
  const rows = Math.ceil(frames / cols);
  const fps = Math.max(0.1, frames / Math.max(0.1, duration));
  ffmpegRun([
    '-i', file,
    '-vf', `fps=${fps.toFixed(4)},scale=${width}:-2,tile=${cols}x${rows}:padding=4:margin=4`,
    '-frames:v', '1', '-update', '1', '-q:v', '3', out,
  ]);
  return { out, frames, cols, rows, duration };
}

/** 把每个镜头的一帧竖排成一张长图（storyboard），供人一眼看完。 */
export function storyboard(frames, out, { width = 768, tileHeight = 1366 } = {}) {
  if (frames.length === 0) throw new Error('storyboard 需要至少一帧');
  const args = [];
  const parts = [];
  const pads = [];
  frames.forEach((frame, i) => {
    args.push('-ss', String(frame.atSeconds), '-i', frame.file);
    parts.push(`[${i}:v]scale=${width}:${tileHeight}:force_original_aspect_ratio=decrease,pad=${width}:${tileHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${i}]`);
    pads.push(`[v${i}]`);
  });
  const filter = frames.length === 1
    ? `${pads[0]}null[out]`
    : `${parts.join(';')};${pads.join('')}vstack=inputs=${frames.length}[out]`;
  args.push('-filter_complex', filter, '-map', '[out]', '-frames:v', '1', '-q:v', '3', '-update', '1', out);
  ffmpegRun(args);
  return { out, frames: frames.length, width, tileHeight, height: tileHeight * frames.length };
}

/** 取最后一帧（作为下一镜的首帧）。 */
export function lastFrame(file, out) {
  ffmpegRun(['-sseof', '-0.15', '-i', file, '-frames:v', '1', '-update', '1', '-q:v', '2', out]);
  return { out };
}

/**
 * 无视觉也能做的技术质检：抽 N 帧缩到 64×64 灰度，算亮度均值/方差与相邻帧差异。
 * 能抓黑屏、死帧（整段静止）、闪白、以及不同 take 之间"其实是同一段"。
 */
export function stats(file, { frames = 8, size = 64 } = {}) {
  const { duration } = probe(file);
  const tmp = `${file}.stats.raw`;
  const fps = Math.max(0.1, frames / Math.max(0.1, duration));
  try {
    ffmpegRun(['-i', file, '-vf', `fps=${fps.toFixed(4)},scale=${size}:${size},format=gray`, '-f', 'rawvideo', tmp]);
    const buf = readFileSync(tmp);
    const per = size * size;
    const count = Math.floor(buf.length / per);
    const frameStats = [];
    for (let f = 0; f < count; f += 1) {
      const base = f * per;
      let sum = 0;
      for (let i = 0; i < per; i += 1) sum += buf[base + i];
      const mean = sum / per;
      let varSum = 0;
      for (let i = 0; i < per; i += 1) varSum += (buf[base + i] - mean) ** 2;
      frameStats.push({ mean: Number(mean.toFixed(1)), std: Number(Math.sqrt(varSum / per).toFixed(1)) });
    }
    const diffs = [];
    for (let f = 1; f < count; f += 1) {
      let d = 0;
      for (let i = 0; i < per; i += 1) d += Math.abs(buf[f * per + i] - buf[(f - 1) * per + i]);
      diffs.push(Number((d / per).toFixed(2)));
    }
    const means = frameStats.map((s) => s.mean);
    return {
      frames: count,
      duration,
      meanLuma: Number((means.reduce((a, b) => a + b, 0) / Math.max(1, means.length)).toFixed(1)),
      minLuma: Math.min(...means),
      maxLuma: Math.max(...means),
      meanDiff: diffs.length ? Number((diffs.reduce((a, b) => a + b, 0) / diffs.length).toFixed(2)) : 0,
      maxDiff: diffs.length ? Math.max(...diffs) : 0,
      // 哈希用于判重：取前 4 帧的量化均值
      signature: frameStats.slice(0, 4).map((s) => Math.round(s.mean / 8)).join('-'),
    };
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * 拼接。clips 可以是路径字符串，也可以是 { file, start, end } 做裁剪。
 * 不假设分辨率/音轨一致：统一 scale+pad 到最大宽度，缺音轨的补静音。
 */
export function concat(clips, out, { onProgress } = {}) {
  const infos = clips.map((clip) => {
    const file = typeof clip === 'string' ? clip : clip.file;
    const start = typeof clip === 'string' ? null : clip.start ?? null;
    const end = typeof clip === 'string' ? null : clip.end ?? null;
    return { file, start, end, ...probe(file) };
  });
  const target = infos.reduce((a, b) => (b.width > a.width ? b : a));
  const W = target.width;
  const H = target.height;
  const fps = 24;

  const args = [];
  infos.forEach((i) => args.push('-i', i.file));
  infos.filter((i) => !i.hasAudio).forEach((i) => {
    const dur = i.end ?? i.duration;
    args.push('-f', 'lavfi', '-t', String(dur), '-i', 'anullsrc=r=48000:cl=stereo');
  });

  const silenceCount = infos.filter((i) => !i.hasAudio).length;
  const parts = [];
  const pads = [];
  let silenceIndex = infos.length;

  infos.forEach((i, idx) => {
    const vTrim = i.start != null || i.end != null
      ? `trim=${i.start != null ? `start=${i.start}:` : ''}${i.end != null ? `end=${i.end}` : ''},setpts=PTS-STARTPTS,`
      : '';
    parts.push(`[${idx}:v]${vTrim}scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}[v${idx}]`);

    const audioIn = i.hasAudio ? `[${idx}:a]` : `[${silenceIndex++}:a]`;
    const aTrim = i.hasAudio && (i.start != null || i.end != null)
      ? `atrim=${i.start != null ? `start=${i.start}:` : ''}${i.end != null ? `end=${i.end}` : ''},asetpts=PTS-STARTPTS,`
      : '';
    parts.push(`${audioIn}${aTrim}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${idx}]`);
    pads.push(`[v${idx}][a${idx}]`);
  });

  const filter = `${parts.join(';')};${pads.join('')}concat=n=${infos.length}:v=1:a=1[vout][aout]`;
  args.push(
    '-filter_complex', filter,
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-crf', '18', '-preset', 'medium',
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart',
    out,
  );

  onProgress?.({ W, H, clips: infos, silenceInputs: silenceCount });
  ffmpegRun(args);

  const planned = infos.reduce((sum, i) => {
    if (i.start == null && i.end == null) return sum + i.duration;
    return sum + Math.min(i.end ?? i.duration, i.duration) - (i.start ?? 0);
  }, 0);
  return { out, width: W, height: H, duration: planned };
}
