// Export: code scenes are drawn frame by frame in headless Chrome (cached, on the GPU and in parallel when possible),
// then one ffmpeg call lays every track together. One export at a time, with a limited number of threads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { CACHE_DIR, getConfig, getTools, politeSpawnArgs } from './env.js';
import { loadProject, projectDir, resolveSrc, slugify } from './projects.js';
import { probe } from './media.js';
import { gpuFailed, openBrowser } from './cdp.js';

const jobs = []; let current = null; let listener = () => { };
export function onJob(fn) { listener = fn; }
const emit = j => listener(publicJob(j));
const publicJob = j => ({ id: j.id, project: j.project, status: j.status, progress: j.progress, message: j.message, file: j.file, error: j.error, started: j.started, finished: j.finished });
export function listJobs() { return jobs.slice(-20).map(publicJob); }
export function busy() { return jobs.some(j => j.status === 'queued' || j.status === 'running'); }

export function startExport(projectId, baseUrl) {
  if (jobs.some(j => j.project === projectId && (j.status === 'queued' || j.status === 'running'))) throw Object.assign(new Error('This project is already exporting'), { status: 409 });
  const job = { id: 'j' + Date.now().toString(36), project: projectId, status: 'queued', progress: 0, message: 'Waiting', baseUrl, procs: new Set(), browsers: new Set(), started: Date.now() };
  jobs.push(job); emit(job); pump();
  return publicJob(job);
}
export function cancelJob(id) {
  const j = jobs.find(x => x.id === id);
  if (!j || (j.status !== 'queued' && j.status !== 'running')) return false;
  j.cancelled = true; j.status = 'cancelled'; j.message = 'Stopped';
  for (const p of j.procs) { try { p.kill('SIGKILL'); } catch { } }
  for (const close of j.browsers) { try { close(); } catch { } }
  emit(j); return true;
}

// the server is stopping: no headless browser or ffmpeg may outlive it
export function stopAll() { for (const j of jobs) cancelJob(j.id); }

async function pump() {
  if (current) return;
  const job = jobs.find(j => j.status === 'queued');
  if (!job) return;
  current = job; job.status = 'running'; emit(job);
  try {
    await runExport(job);
    if (!job.cancelled) { job.status = 'done'; job.progress = 1; job.message = 'Saved ' + path.basename(job.file); }
  } catch (e) {
    if (!job.cancelled) { job.status = 'failed'; job.error = e.message; job.message = 'Export failed'; }
  }
  job.finished = Date.now(); emit(job); current = null;
  if (job.tmpOut) fs.rm(job.tmpOut, { force: true }, () => { });
  pump();
}

async function runExport(job) {
  const p = loadProject(job.project), dir = projectDir(job.project);
  const total = timelineEnd(p);
  if (total <= 0) throw new Error('The timeline is empty');
  const hiddenTracks = new Set(p.tracks.filter(t => t.hidden).map(t => t.id)), mutedTracks = new Set(p.tracks.filter(t => t.muted).map(t => t.id));

  // 1. scenes → cached transparent videos
  const sceneClips = p.clips.filter(c => c.type === 'scene' && !hiddenTracks.has(c.track));
  const sceneFiles = new Map();
  const scenes = [...new Set(sceneClips.map(c => c.src))];
  for (let i = 0; i < scenes.length; i++) {
    if (job.cancelled) return;
    const label = () => `Drawing scene ${i + 1} of ${scenes.length}${job.gpu ? ` on ${job.gpu}` : ''}${job.workers > 1 ? ` (${job.workers} at once)` : ''}`;
    job.message = label(); emit(job);
    sceneFiles.set(scenes[i], await renderScene(job, p, scenes[i], frac => { job.progress = 0.75 * (i + frac) / scenes.length; job.message = label(); emit(job); }));
  }

  // 2. one ffmpeg graph
  job.message = 'Encoding'; emit(job);
  const { args } = await buildCommand(p, job.project, sceneFiles, { hiddenTracks, mutedTracks, total });
  const outDir = path.join(dir, 'exports'); fs.mkdirSync(outDir, { recursive: true });
  let n = 1; const base = slugify(p.name);
  while (fs.existsSync(path.join(outDir, `${base}_v${n}.mp4`))) n++;
  const out = path.join(outDir, `${base}_v${n}.mp4`), tmp = out.replace(/\.mp4$/, '.part.mp4');
  job.tmpOut = tmp;
  const threads = String(getConfig().exportThreads || 2);
  const full = ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:1', ...args,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String({ small: 26, standard: 20, high: 16 }[getConfig().exportQuality] || 20), '-pix_fmt', 'yuv420p', '-threads', threads, '-filter_threads', threads,
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', String(total), tmp];
  await ffmpeg(job, full, sec => { job.progress = (sceneClips.length ? 0.75 : 0) + (sceneClips.length ? 0.25 : 1) * Math.min(1, sec / total); emit(job); });
  if (job.cancelled) return;
  fs.renameSync(tmp, out); job.tmpOut = null;
  job.file = path.relative(dir, out);
}

export function timelineEnd(p) {
  return p.clips.reduce((m, c) => Math.max(m, c.start + (c.out - c.in)), 0);
}

export async function buildCommand(p, projectId, sceneFiles, { hiddenTracks = new Set(), mutedTracks = new Set(), total = timelineEnd(p) } = {}) {
  const W = p.width, H = p.height, fps = p.fps, args = [], f = [], audio = [];
  let n = 0;
  const input = (file, pre = []) => { args.push(...pre, '-i', file); return n++; };
  f.push(`color=c=black:s=${W}x${H}:r=${fps}:d=${total.toFixed(3)},format=yuv420p[base]`);
  let cur = 'base', k = 0;
  const videoTracks = p.tracks.filter(t => t.kind === 'video' && !hiddenTracks.has(t.id)).reverse();   // bottom first
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=decrease,format=rgba,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
  for (const t of videoTracks) {
    for (const c of p.clips.filter(c => c.track === t.id).sort((a, b) => a.start - b.start)) {
      const dur = c.out - c.in, end = c.start + dur;
      let label;
      if (c.type === 'image') {
        const i = input(resolveSrc(projectId, c.src), ['-loop', '1', '-framerate', String(fps), '-t', dur.toFixed(3)]);
        label = `[${i}:v]fps=${fps},${fit}`;
      } else if (c.type === 'scene') {
        const file = sceneFiles.get(c.src); if (!file) continue;
        const i = input(file);   // drawn at the project's size already: no scaling or padding
        label = `[${i}:v]trim=start=${c.in}:end=${c.out},setpts=PTS-STARTPTS`;
      } else if (c.type === 'video') {
        const file = resolveSrc(projectId, c.src); if (!fs.existsSync(file)) continue;
        const info = await probe(file);
        const i = input(file);
        if (info.hasVideo) label = `[${i}:v]trim=start=${c.in}:end=${c.out},setpts=PTS-STARTPTS,fps=${fps},${fit}`;
        if (info.hasAudio && !c.muted && c.volume > 0 && !mutedTracks.has(c.track)) audio.push({ i, c });
      }
      if (!label) continue;
      f.push(`${label},setpts=PTS+${c.start.toFixed(3)}/TB[v${k}]`);
      f.push(`[${cur}][v${k}]overlay=eof_action=pass:enable='between(t,${c.start.toFixed(3)},${end.toFixed(3)})'[o${k}]`);
      cur = `o${k}`; k++;
    }
  }
  for (const c of p.clips.filter(c => c.type === 'audio' && !c.muted && c.volume > 0 && !mutedTracks.has(c.track))) {
    const file = resolveSrc(projectId, c.src); if (!fs.existsSync(file)) continue;
    audio.push({ i: input(file), c });
  }
  f.push(`[${cur}]format=yuv420p[vout]`);
  if (audio.length) {
    const labels = audio.map(({ i, c }, j) => {
      const ms = Math.round(c.start * 1000);
      f.push(`[${i}:a]atrim=start=${c.in}:end=${c.out},asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo,volume=${c.volume}${ms ? `,adelay=${ms}:all=1` : ''}[a${j}]`);
      return `[a${j}]`;
    });
    f.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0:dropout_transition=0,apad=whole_dur=${total.toFixed(3)}[aout]`);
  } else {
    const i = input(`anullsrc=r=48000:cl=stereo`, ['-f', 'lavfi', '-t', total.toFixed(3)]);
    f.push(`[${i}:a]anull[aout]`);
  }
  args.push('-filter_complex', f.join(';'), '-map', '[vout]', '-map', '[aout]', '-r', String(fps));
  return { args };
}

function ffmpeg(job, args, onTime) {
  return new Promise((resolve, reject) => {
    const [cmd, a] = politeSpawnArgs(getTools().ffmpeg, args, { foreground: true });
    const p = spawn(cmd, a, { stdio: ['pipe', 'pipe', 'pipe'] });
    job.procs.add(p);
    let err = '', buf = '';
    p.stdout.on('data', d => {
      buf += d; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) { const m = /^out_time_us=(\d+)/.exec(l); if (m) onTime(+m[1] / 1e6); }
    });
    p.stderr.on('data', d => { err = (err + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', code => { job.procs.delete(p); code === 0 || job.cancelled ? resolve() : reject(new Error(err.trim().split('\n').slice(-2).join(' ') || 'ffmpeg failed')); });
  });
}

// ---- scenes
// Each scene is drawn once into a lossless cached video (reused by later exports until a scene file changes):
// - on the graphics chip when headless Chrome can use it (see cdp.js);
// - by several browsers at once, each drawing its own stretch of frames (renderOut(t) is a pure function of t), joined
//   without re-encoding; scene.json "sequential": true keeps one browser for scenes that break that rule;
// - pages that are one full-frame canvas hand over raw pixels with a same-origin POST to /api/export-sink (no PNG
//   encode or decode per frame); other pages are screenshotted;
// - opaque scenes ("transparent": false) are stored as lossless H.264 RGB, transparent ones as Ut Video with alpha.
const CACHE_VERSION = 'v2';
function sceneKey(dir, p) {
  const h = crypto.createHash('sha1').update(`${CACHE_VERSION}|${p.width}x${p.height}@${p.fps}`);
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else { const s = fs.statSync(f); h.update(`${f}|${s.size}|${s.mtimeMs}`); } } };
  walk(dir);
  return h.digest('hex').slice(0, 20);
}
export function sceneCacheDir() { return path.join(CACHE_DIR, 'scenes'); }

// raw frames posted by scene pages: token → { size, write(chunk) → Promise }
const sinks = new Map();
export async function acceptFrame(token, req) {
  const sink = sinks.get(token);
  if (!sink) throw Object.assign(new Error('No export is waiting for this frame'), { status: 404 });
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > sink.size) break; chunks.push(c); }
  if (n !== sink.size) throw Object.assign(new Error(`Frame has ${n} bytes, expected ${sink.size}`), { status: 400 });
  await sink.write(Buffer.concat(chunks, n));
}

// How many browsers may draw at once: the processor threads set for exports, at most 4, one for short or
// "sequential" scenes. Memory decides the real number once the first browser has loaded the scene (see drawScene).
export function sceneWorkers(frames, meta = {}) {
  if (meta.sequential === true) return 1;
  const env = +process.env.CODEMOTION_EXPORT_WORKERS;
  if (env > 0) return Math.min(env, 8);
  const threads = +getConfig().exportThreads || 2;
  return Math.max(1, Math.min(4, threads, Math.floor(frames / 60) || 1));
}
const GB = 1024 ** 3;
// More browsers only while the computer keeps 2 GB free for everything else (a heavy WebGL film can need 2 GB per
// browser; too many at once would make the system kill programs to free memory).
export function affordableWorkers(perWorker, freeBytes = os.freemem()) {
  return Math.max(0, Math.floor((freeBytes - 2 * GB) / Math.max(perWorker, 0.5 * GB)));
}

async function renderScene(job, p, src, onProgress) {
  const dir = resolveSrc(job.project, src);
  const out = path.join(sceneCacheDir(), sceneKey(dir, p) + '.mkv');
  if (fs.existsSync(out)) { onProgress(1); return out; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8')); } catch { }
  const dur = +meta.duration > 0 ? +meta.duration : 5, frames = Math.max(1, Math.round(dur * p.fps));
  const workers = sceneWorkers(frames, meta);
  try { return await drawScene(job, p, src, meta, frames, workers, out, true, onProgress); }
  catch (e) {
    if (job.cancelled || !job.usedGpu) throw e;
    console.error(`Export: drawing ${src} on the graphics chip failed (${e.message}); drawing it again in software.`);
    gpuFailed();   // the graphics chip did not cope: draw the scene again in software
    job.usedGpu = false; job.gpu = null;
    job.message = 'Drawing again without the graphics chip'; emit(job);
    return await drawScene(job, p, src, meta, frames, workers, out, false, onProgress);
  }
}

// Frames are handed out in batches; each batch becomes its own part file, and the parts are joined in order.
async function drawScene(job, p, src, meta, frames, maxWorkers, out, gpu, onProgress) {
  const opaque = meta.transparent === false;
  job.workers = 1;
  const size = maxWorkers > 1 ? Math.max(p.fps * 2, Math.ceil(frames / (maxWorkers * 6))) : frames;
  const batches = [];
  for (let a = 0, i = 0; a < frames; a += size, i++) batches.push({ a, b: Math.min(frames, a + size), file: `${out}.part${i}.mkv` });
  let next = 0;
  const state = { done: 0, failed: null, take: () => (state.failed || job.cancelled || next >= batches.length) ? null : batches[next++] };
  const tick = () => onProgress(Math.min(0.99, state.done / frames));
  const running = [];
  const start = onWarm => { const w = drawWorker(job, p, src, opaque, meta, gpu, state, tick, onWarm).catch(e => { state.failed ||= e; }); running.push(w); };
  try {
    // the first browser measures what one costs; then add as many as memory and the processor allow
    await new Promise(resolve => {
      start(bytes => {
        const extra = state.failed || job.cancelled ? 0 : Math.min(maxWorkers - 1, bytes ? affordableWorkers(bytes * 1.4) : maxWorkers - 1);
        job.workers = 1 + Math.max(0, extra);
        for (let k = 0; k < extra && next < batches.length; k++) start();
        resolve();
      });
      running[0].then(resolve);
    });
    for (let i = 0; i < running.length; i++) await running[i];   // the list may grow while waiting
    if (state.failed) throw state.failed;
    if (job.cancelled) throw new Error('cancelled');
    const tmp = out + '.part.mkv';
    if (batches.length === 1) fs.renameSync(batches[0].file, tmp);
    else {
      const list = out + '.parts.txt';
      fs.writeFileSync(list, batches.map(x => `file '${x.file.replace(/'/g, `'\\''`)}'`).join('\n') + '\n');
      try { await ffmpeg(job, ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', tmp], () => { }); }
      finally { fs.rm(list, { force: true }, () => { }); }
    }
    if (job.cancelled) throw new Error('cancelled');
    fs.renameSync(tmp, out);
    onProgress(1);
    return out;
  } finally {
    state.failed ||= job.cancelled ? new Error('cancelled') : null;
    await Promise.all(running);
    for (const f of [...batches.map(x => x.file), out + '.part.mkv']) fs.rm(f, { force: true }, () => { });
  }
}

// One browser: loads the scene once, then draws batch after batch, each into its own part file.
// onWarm(bytes) is called once after a few frames with the browser's memory (null where it cannot be measured).
async function drawWorker(job, p, src, opaque, meta, gpu, state, tick, onWarm) {
  const W = p.width, H = p.height;
  if (state.failed || job.cancelled) return;
  const browser = await openBrowser({ gpu });
  const { page } = browser;
  job.browsers.add(browser.close);
  if (browser.gpu) { job.usedGpu = true; job.gpu = browser.gpu; }
  const token = crypto.randomBytes(16).toString('hex');
  let ff = null, warm = !onWarm;
  try {
    await page.send('Page.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await page.send('Emulation.setDefaultBackgroundColorOverride', { color: opaque ? { r: 0, g: 0, b: 0, a: 1 } : { r: 0, g: 0, b: 0, a: 0 } });
    await page.send('Page.navigate', { url: `${job.baseUrl}/p/${encodeURIComponent(job.project)}/files/${src}/index.html` });
    let ready = false;
    for (let i = 0; i < 300 && !ready; i++) {
      if (job.cancelled || state.failed) return;
      await new Promise(r => setTimeout(r, 100));
      try { ready = await page.eval('window.READY === true || (typeof window.renderOut === "function" && document.readyState === "complete" && (window.__cmWait = (window.__cmWait || 0) + 1) > 50)', 5000); } catch { }
    }
    if (!(await page.eval('typeof window.renderOut === "function"'))) throw new Error(`Scene ${src} has no window.renderOut(t)`);

    // a page that is one full-frame canvas hands over its pixels directly
    const canvas = meta.capture !== 'screen' && await page.eval(`(${setupCanvasCapture})(${W}, ${H}, ${opaque}, ${JSON.stringify(`/api/export-sink/${token}`)})`);
    const input = canvas ? ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-framerate', String(p.fps), '-i', '-']
      : ['-f', 'image2pipe', '-framerate', String(p.fps), '-c:v', 'png', '-i', '-'];
    const codec = opaque ? ['-c:v', 'libx264rgb', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'bgr24'] : ['-c:v', 'utvideo', '-pix_fmt', 'gbrap'];
    let write = null;
    if (canvas) sinks.set(token, { size: W * H * 4, write: buf => write(buf) });
    let drawn = 0;

    for (let batch; (batch = state.take());) {
      const [cmd, args] = politeSpawnArgs(getTools().ffmpeg, ['-y', '-v', 'error', ...input, ...codec, '-threads', '2', batch.file], { foreground: true });
      ff = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
      const enc = ff; job.procs.add(enc);
      let err = ''; enc.stderr.on('data', d => { err = (err + d).slice(-2000); });
      enc.stdin.on('error', () => { });
      const done = new Promise((res, rej) => enc.on('close', c => { job.procs.delete(enc); c === 0 ? res() : rej(new Error(err.trim() || 'Scene encode failed')); }));
      const closed = done.then(() => { throw new Error('The scene encoder stopped early'); });
      closed.catch(() => { }); done.catch(() => { });
      write = async buf => { if (!enc.stdin.write(buf)) await Promise.race([new Promise(r => enc.stdin.once('drain', r)), closed]); };

      for (let fr = batch.a; fr < batch.b; fr++) {
        if (job.cancelled || state.failed) throw new Error('cancelled');
        const t = (fr / p.fps).toFixed(6);
        if (canvas) await page.eval(`window.__cmCapture(${t})`, 60000);
        else {
          await page.eval(`window.renderOut(${t}); 0`, 60000);
          const shot = await page.send('Page.captureScreenshot', { format: 'png', fromSurface: true, optimizeForSpeed: true });
          await write(Buffer.from(shot.data, 'base64'));
        }
        state.done++; drawn++;
        if (state.done % 5 === 0) tick();
        if (!warm && drawn >= 15) { warm = true; onWarm(browser.memory()); }
      }
      enc.stdin.end();
      await done;
      ff = null;
    }
  } catch (e) {
    try { ff?.kill('SIGKILL'); } catch { }
    if (!(job.cancelled || (state.failed && e.message === 'cancelled'))) throw e;
  } finally {
    if (!warm) onWarm(browser.memory());
    sinks.delete(token);
    browser.close(); job.browsers.delete(browser.close);
  }
}

// Runs inside the scene page. If the page shows exactly one canvas of the project's size filling the viewport,
// installs window.__cmCapture(t): draw second t, read the pixels (over the page background, or black for opaque
// scenes) and POST them raw to the export. Returns false for any other page, which is then screenshotted.
function setupCanvasCapture(W, H, opaque, url) {
  const skip = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TEMPLATE', 'NOSCRIPT', 'TITLE', 'HEAD']);
  const shown = [...document.body.querySelectorAll('*')].filter(e => {
    if (skip.has(e.tagName)) return false;
    const cs = getComputedStyle(e);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && e.getClientRects().length > 0;
  });
  const visibleText = document.body.innerText.trim();
  if (shown.length !== 1 || shown[0].tagName !== 'CANVAS' || visibleText) return false;
  const c = shown[0], r = c.getBoundingClientRect(), cs = getComputedStyle(c);
  if (c.width !== W || c.height !== H || Math.round(r.left) !== 0 || Math.round(r.top) !== 0 || Math.round(r.width) !== W || Math.round(r.height) !== H) return false;
  if (cs.filter !== 'none' || +cs.opacity !== 1 || cs.transform !== 'none' || cs.mixBlendMode !== 'normal' || cs.clipPath !== 'none') return false;
  // what shows behind transparent canvas pixels in a screenshot
  const bgOf = el => { const m = /rgba?\(([^)]+)\)/.exec(getComputedStyle(el).backgroundColor); const v = m ? m[1].split(',').map(Number) : [0, 0, 0, 0]; return (v[3] ?? 1) > 0 ? `rgba(${v.join(',')})` : null; };
  const fill = bgOf(document.body) || bgOf(document.documentElement) || (opaque ? '#000' : null);
  let own = null;
  const scratch = document.createElement('canvas'); scratch.width = W; scratch.height = H;
  const sx = scratch.getContext('2d');
  window.__cmCapture = async t => {
    window.renderOut(t);
    if (own === null) own = c.getContext('2d') || false;   // false: WebGL canvas, read it through the scratch canvas
    let x = own;
    if (fill || !own) {   // in the same task as the drawing, so a WebGL drawing buffer is still there
      sx.globalCompositeOperation = 'copy'; sx.fillStyle = fill || 'rgba(0,0,0,0)'; sx.fillRect(0, 0, W, H);
      sx.globalCompositeOperation = 'source-over'; sx.drawImage(c, 0, 0);
      x = sx;
    }
    const px = x.getImageData(0, 0, W, H).data;
    const res = await fetch(url, { method: 'POST', body: px });
    if (!res.ok) throw new Error('Code Motion did not take the frame: ' + res.status + ' ' + await res.text());
    if (window.gc) window.gc({ type: 'minor' });   // let go of the 8 MB-a-frame pixel buffers right away
    return 0;
  };
  return true;
}
