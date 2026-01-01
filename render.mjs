// node render.mjs <out_prefix> <frames> [query]
// Headless Chromium (Playwright) renders web/<PAGE> frame by frame; raw RGBA pixels are piped to ffmpeg:
//   <prefix>.mkv lossless master, <prefix>.mp4 H.264 CRF12 delivery, <prefix>.framemd5 per-frame checksums.
// Env: GL=swiftshader|llvmpipe-egl|llvmpipe-x11  PAGE=index.html  STATS=<file.json>  SEED=<int>  FONTCONFIG_FILE=fontconfig/fonts.conf
import { chromium } from 'playwright'; import http from 'http'; import fs from 'fs'; import path from 'path'; import { spawn } from 'child_process';
const [,, prefix, spec, qs = '?w=1080'] = process.argv;  
const W = 1080, H = 1920, OUT = process.env.OUT || 'pipe', GL = process.env.GL || 'swiftshader', SEED = +(process.env.SEED || 20261203);
let frames = []; for (const part of spec.split(',')) { if (part.includes('-')) { const [a, b, st] = part.split('-').map(Number); for (let f = a; f <= b; f += (st || 1)) frames.push(f); } else frames.push(+part); }
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'web');
const types = { js: 'text/javascript', mjs: 'text/javascript', html: 'text/html', css: 'text/css', json: 'application/json', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif', ktx2: 'image/ktx2', svg: 'image/svg+xml',
  hdr: 'application/octet-stream', exr: 'application/octet-stream', bin: 'application/octet-stream', glb: 'model/gltf-binary', gltf: 'model/gltf+json', wasm: 'application/wasm', woff2: 'font/woff2', ttf: 'font/ttf', mp3: 'audio/mpeg', wav: 'audio/wav' };

// ---- ffmpeg sink ----
let ff = null, ffDone = null;
if (OUT === 'pipe') {
  fs.mkdirSync(path.dirname(path.resolve(prefix)), { recursive: true });
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', '30', '-i', '-',
    '-filter_complex', '[0:v]vflip,format=rgb24,split=3[m][d][h];[d]scale=out_color_matrix=bt709:out_range=tv:flags=lanczos+accurate_rnd+full_chroma_int,format=yuv420p[dv]',
    '-map', '[m]', '-c:v', 'libx264rgb', '-preset', process.env.MASTER_PRESET || 'medium', '-qp', '0', '-pix_fmt', 'rgb24', '-x264-params', 'keyint=60:min-keyint=60:scenecut=0', '-r', '30', `${prefix}.mkv`,
    '-map', '[dv]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '12', '-profile:v', 'high', '-level', '5.1',
    '-x264-params', 'keyint=60:min-keyint=60:scenecut=0:open-gop=0:bframes=3',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-r', '30', '-video_track_timescale', '30000', `${prefix}.mp4`,
    '-map', '[h]', '-f', 'framemd5', `${prefix}.framemd5`];
  ff = spawn(process.env.FFMPEG || 'ffmpeg', args, { stdio: ['pipe', 'inherit', 'inherit'] });
  ffDone = new Promise((res, rej) => ff.on('close', c => c === 0 ? res() : rej(new Error('ffmpeg exit ' + c))));
} else fs.mkdirSync(prefix, { recursive: true });
let got = 0;
const srv = http.createServer((q, s) => {
  if (q.method === 'POST' && q.url.startsWith('/frame')) {
    const bufs = []; q.on('data', d => bufs.push(d)); q.on('end', () => {
      const buf = Buffer.concat(bufs); if (buf.length !== W * H * 4) { s.writeHead(400); return s.end('bad size ' + buf.length); }
      got++; if (ff.stdin.write(buf)) { s.writeHead(204); s.end(); } else ff.stdin.once('drain', () => { s.writeHead(204); s.end(); });
    }); return;
  }
  const p = path.join(root, decodeURIComponent(q.url.split('?')[0])); if (!fs.existsSync(p)) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'Content-Type': types[p.split('.').pop()] || 'application/octet-stream' }); fs.createReadStream(p).pipe(s);
}).listen(0);
await new Promise(r => srv.on('listening', r));

const GLARGS = {
  swiftshader: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  'llvmpipe-egl': ['--use-gl=angle', '--use-angle=gl-egl', '--ignore-gpu-blocklist', '--enable-gpu', '--disable-software-rasterizer'],
  'llvmpipe-x11': ['--use-gl=angle', '--use-angle=gl', '--ignore-gpu-blocklist', '--enable-gpu', '--disable-software-rasterizer'],
};
const b = await chromium.launch({ args: GLARGS[GL] }); const bver = b.version();
const pg = await b.newPage({ viewport: { width: W, height: H } });
await pg.addInitScript((seed) => { let a = seed >>> 0; Math.random = function () { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }, SEED);
// Offline guarantee: every request must hit the local snapshot server; anything else is aborted and fails the render.
const external = [];
await pg.route('**/*', (r) => { const u = new URL(r.request().url()); if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return r.continue(); external.push(u.href); return r.abort(); });
pg.on('requestfailed', q => { if (!q.url().startsWith('http://localhost')) return; console.log('REQFAIL', q.url(), q.failure()?.errorText); });
pg.on('response', q => { if (q.status() >= 400) console.log('HTTP', q.status(), q.url()); });
pg.on('console', m => { const t = m.text(); if (!t.startsWith('THREE')) console.log('PAGE', t); }); pg.on('pageerror', e => console.log('ERR', e.message));
const t00 = Date.now();
await pg.goto(`http://localhost:${srv.address().port}/${process.env.PAGE || 'index.html'}${qs}`);
await pg.waitForFunction(() => window.ready || window.err, null, { timeout: 240000, polling: 500 });
if (await pg.evaluate(() => window.err)) { console.log('page error', await pg.evaluate(() => window.err)); process.exit(1); }
const glinfo = await pg.evaluate(() => { const c = document.getElementById('c'); const g = c.getContext('webgl2') || c.getContext('webgl'); const e = g.getExtension('WEBGL_debug_renderer_info');
  window.__gl = g; window.__px = new Uint8Array(c.width * c.height * 4); const a = g.getContextAttributes();
  return { renderer: e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER), size: [c.width, c.height], alpha: a.alpha, aa: a.antialias }; });
console.log('browser', bver, 'GL', GL, JSON.stringify(glinfo));
if (glinfo.size[0] !== W || glinfo.size[1] !== H) { console.log('canvas size mismatch'); process.exit(1); }
console.log('init', ((Date.now() - t00) / 1000).toFixed(1), 's');
const checkNet = () => { if (external.length) { console.log('::error::external network requests (snapshot must be self-contained):', [...new Set(external)].slice(0, 20).join(' ')); process.exit(3); } }; checkNet();
const t0 = Date.now(); let n = 0;
for (const f of frames) {
  if (OUT === 'pipe') {
    const r = await pg.evaluate(async (f) => { window.renderFrame(f); const g = window.__gl, px = window.__px;
      g.readPixels(0, 0, g.drawingBufferWidth, g.drawingBufferHeight, g.RGBA, g.UNSIGNED_BYTE, px);
      let na = 0; for (let i = 3; i < px.length; i += 4) if (px[i] !== 255) na++;
      const res = await fetch('/frame?f=' + f, { method: 'POST', body: px }); return na ? -na : res.status; }, f);
    if (r < 0) { console.log(`::warning::frame ${f}: ${-r} pixels with alpha<255 (capture drops alpha)`); }
    else if (r !== 204) { console.log('frame post failed', f, r); process.exit(1); }
  } else {
    const d = await pg.evaluate((f) => { window.renderFrame(f); return document.getElementById('c').toDataURL('image/png'); }, f);
    fs.writeFileSync(path.join(prefix, `f${String(f).padStart(4, '0')}.png`), Buffer.from(d.split(',')[1], 'base64'));
  }
  n++; if (n % 10 === 0) console.log(`frame ${f} (${n}/${frames.length}) ${((Date.now() - t0) / n / 1000).toFixed(2)} s/frame`);
}
const spf = n ? (Date.now() - t0) / n / 1000 : 0;
checkNet(); await b.close(); srv.close();
if (ff) { ff.stdin.end(); await ffDone; if (got !== frames.length) { console.log(`piped ${got} != ${frames.length}`); process.exit(1); } }
const encs = (Date.now() - t0) / 1000 - spf * n;
console.log(`done ${n} frames, ${spf.toFixed(3)} s/frame (render+capture), encoder tail ${encs.toFixed(1)} s`);
if (process.env.STATS) fs.writeFileSync(process.env.STATS, JSON.stringify({ frames: n, init_s: (t0 - t00) / 1000, s_per_frame: spf, encoder_tail_s: encs, browser: bver, gl: GL, renderer: glinfo.renderer }));
process.exit(0);
