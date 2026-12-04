// A tiny headless-Chrome driver over the DevTools protocol (Node's built-in WebSocket). No npm packages.
// Exports draw scenes on the computer's graphics chip when headless Chrome can use it: without it Chrome draws WebGL
// and canvas in software (SwiftShader), which is often 50–100× slower. The first export probes once which flags
// give a real GPU and remembers the answer while the server runs; software stays the fallback.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CACHE_DIR, IS_LINUX, IS_MAC, IS_WIN, getTools } from './env.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

const BASE_FLAGS = ['--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
  '--mute-audio', '--disable-extensions', '--disable-background-networking', '--force-color-profile=srgb',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--js-flags=--expose-gc'];   // exports free each frame's pixel buffer at once (window.gc)
const GPU_VARIANTS = IS_LINUX ? [
  ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan'],
  ['--enable-gpu', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=gl'],
] : IS_MAC ? [['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=metal']]
  : IS_WIN ? [['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11']] : [];
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;
const RENDERER = `(() => { const c = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl');
  if (!c) return ''; const e = c.getExtension('WEBGL_debug_renderer_info'); return String(e ? c.getParameter(e.UNMASKED_RENDERER_WEBGL) : c.getParameter(c.RENDERER)); })()`;

let gpuPick = null;   // Promise<{ flags, name }>
function pickGpu() {
  if (gpuPick) return gpuPick;
  gpuPick = (async () => {
    if (process.env.CODEMOTION_GPU !== '0') for (const flags of GPU_VARIANTS) {
      let b = null;
      try {
        b = await launch(flags);
        const name = await b.page.eval(RENDERER, 8000);
        if (name && !SOFTWARE.test(name)) return { flags, name: cleanName(name) };
      } catch { } finally { b?.close(); }
    }
    return { flags: [], name: null };
  })();
  return gpuPick;
}
// "ANGLE (Intel, Vulkan 1.4 (Intel(R) Iris(R) Xe Graphics (TGL GT2) (0x9A49)), Mesa)" → "Intel Iris Xe Graphics (TGL GT2)"
export function cleanName(s) {
  let n = String(s).replace(/^ANGLE \(/, '');
  const vk = /Vulkan [\d.]+ \((.+?)\s*\(0x[0-9a-f]+\)\)/i.exec(n);
  n = vk ? vk[1] : (n.split(',')[1] || n).replace(/ANGLE Metal Renderer:\s*/i, '').replace(/,? ?(OpenGL|Direct3D).*$/i, '');
  return n.replace(/\((R|TM)\)/g, '').replace(/\s+/g, ' ').trim().replace(/^Mesa /, '').slice(0, 60);
}
// When a GPU export fails, the rest of this server's life draws in software.
export function gpuFailed() { gpuPick = Promise.resolve({ flags: [], name: null }); }
export async function gpuInfo() { return (await pickGpu()).name; }

// gpu: draw on the graphics chip when possible. Returns { page, close, gpu } (gpu: the chip's name, or null).
export async function openBrowser({ gpu = false } = {}) {
  const pick = gpu ? await pickGpu() : { flags: [], name: null };
  const b = await launch(pick.flags);
  return { ...b, gpu: pick.name };
}

async function launch(extra) {
  const bin = getTools().browser;
  if (!bin) throw new Error('No Chrome, Chromium or Edge found (needed to export code scenes). Set CODEMOTION_BROWSER.');
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const profile = fs.mkdtempSync(path.join(CACHE_DIR, 'chrome-profile-'));
  const proc = spawn(bin, [...BASE_FLAGS, ...extra, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore', detached: process.platform !== 'win32' });
  const close = () => {
    try { process.platform !== 'win32' ? process.kill(-proc.pid, 'SIGKILL') : proc.kill('SIGKILL'); } catch { }
    setTimeout(() => fs.rm(profile, { recursive: true, force: true }, () => { }), 500);
  };
  try {
    let port = null;
    for (let i = 0; i < 100 && !port; i++) {
      await sleep(100);
      try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch { }
      if (proc.exitCode != null) throw new Error('The browser closed at start');
    }
    if (!port) throw new Error('The browser did not start');
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const target = list.find(t => t.type === 'page');
    const page = await connect(target.webSocketDebuggerUrl);
    return { page, close: () => { page.close(); close(); }, memory: () => groupMemory(proc.pid) };
  } catch (e) { close(); throw e; }
}

// Resident memory of the browser and all its helper processes (they share its process group), in bytes; null where
// /proc does not exist. Shared pages count once per process, so this errs on the high side.
function groupMemory(pgid) {
  if (!IS_LINUX) return null;
  let total = 0;
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
        if (+st.slice(st.lastIndexOf(')') + 2).split(' ')[2] !== pgid) continue;
        total += +fs.readFileSync(`/proc/${d}/statm`, 'utf8').split(' ')[1] * 4096;
      } catch { }
    }
  } catch { return null; }
  return total || null;
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0; const waiting = new Map();
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res, rej) => { const i = ++id; waiting.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
      },
      async eval(expr, timeout = 30000) {
        let timer;
        const r = await Promise.race([
          this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('The page did not answer')), timeout); }),
        ]).finally(() => clearTimeout(timer));
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] || r.exceptionDetails.text);
        return r.result?.value;
      },
      close() { try { ws.close(); } catch { } },
    });
    ws.onerror = () => reject(new Error('Could not talk to the browser'));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); }
    };
    ws.onclose = () => { for (const w of waiting.values()) w.rej(new Error('The browser closed')); waiting.clear(); };
  });
}
