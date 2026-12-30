/* 얼굴 가림 엔진 — PC 화면(app.js)과 모바일 화면(mobile.js)이 함께 쓴다. 화면 요소는 건드리지 않는다.
   모든 처리는 브라우저 안에서만 이뤄진다.
   사진은 한 장면짜리로 다룬다(S.photo). 찾기와 그리기는 영상과 같은 함수를 쓴다.
   흐름: 영상 불러오기 → 일정 간격으로 얼굴 검출 → 얼굴별 궤적(track)으로 묶기 → 캔버스에 가려 그리기 → 새 영상으로 저장
   쓰는 법: const E = FaceEngine(video, opt)
     video  화면에 보이지 않는 <video>. 분석과 미리보기가 이 영상을 본다
     opt    설정 값 모음(문자열). 엔진은 필요할 때마다 opt.이름 으로 읽는다 */
window.FaceEngine = (video, opt) => {
'use strict';

const EMOJI = ['😀', '😎', '🥳', '🤗', '😺', '🐻', '🐼', '🐰'];
const PICKS = EMOJI.concat(['🐶', '🦊', '🐯', '🦁', '🐸', '🐵', '🐷', '🐨']);   // 사람별로 고를 수 있는 이모지. 얼굴을 잘 덮는 둥근 것만 둔다
const MAXGAP = 1.5;   // 이 시간 안에 다시 잡히면 같은 얼굴로 잇는다(초)
const SURE_TIME = 0.29;  // 자세 모델이 이 시간(초) 이상 머리로 봐야 사람으로 믿는다. 프레임 수로 세면 매 프레임 분석에서 0.07초짜리 착각도 통과한다
const SENS = { 1: 0.6, 2: 0.5, 3: 0.4, 4: 0.3, 5: 0.2 };
const HAS_FILTER = 'filter' in document.createElement('canvas').getContext('2d');

const S = { file: null, url: null, photo: null, dur: 0, W: 0, H: 0, tracks: [], manual: [], nextId: 1,
            busy: null, cancel: false, result: null, audio: null, drag: null, fps: 0, step: 0.2, hold: 0.24, sel: null, undo: [], frameT: null, overlaps: [], scenes: [],
            scan: 'none', seen: 0, noPose: false };   // scan: 얼굴 찾기가 어디까지 됐나(none 안 함, part 중간에 멈춤, error 문제가 생김, done 끝까지), seen: 찾은 데까지의 시각
let say = () => {};   // 진행 상황을 알리는 함수. 분석이나 저장을 시작할 때 화면 쪽에서 넘겨준다

/* ---------- 작은 도구들 ---------- */
const fmt1 = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), x = (t % 60).toFixed(1); return m + ':' + x.padStart(4, '0'); };
const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60); return m + ':' + String(s).padStart(2, '0'); };
const nextFrame = cb => video.requestVideoFrameCallback
  ? video.requestVideoFrameCallback(cb) : requestAnimationFrame(t => cb(t, null));
function seekTo(t) {
  if (S.photo) return Promise.resolve();
  return new Promise(res => {
    t = Math.min(Math.max(0, t), Math.max(0, S.dur - 0.001));
    if (Math.abs(video.currentTime - t) < 1e-3 && video.readyState >= 2) return res();
    let done = false;
    const fin = () => { if (done) return; done = true; video.removeEventListener('seeked', fin); res(); };
    video.addEventListener('seeked', fin);
    setTimeout(fin, 3000);
    video.currentTime = t;
  });
}

/* ---------- 검출 모델 ---------- */
let poseModel = null;
const modelReady = (async () => {
  await faceapi.nets.ssdMobilenetv1.loadFromUri('model');
  const c = document.createElement('canvas'); c.width = c.height = 512;
  await faceapi.detectAllFaces(c, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 })); // 예열
  // 자세 모델: 코·눈·귀·어깨 위치로 머리를 찾는다. 얼굴이 안 보여도(등, 옆, 분장) 잡힌다.
  try { poseModel = await faceapi.tf.loadGraphModel('model/movenet-multipose.json'); } catch (e) { console.warn(e); }
})();

/* ---------- 영상 불러오기 ---------- */
function reset(f) {
  video.pause(); if (S.url) URL.revokeObjectURL(S.url);
  Object.assign(S, { file: f, url: null, photo: null, W: 0, H: 0, dur: 0, fps: 0, tracks: [], manual: [], nextId: 1, result: null, sel: null, undo: [], frameT: null, overlaps: [], scenes: [], scan: 'none', seen: 0, noPose: false }); pic = video;
}
function open(f) { reset(f); S.url = URL.createObjectURL(f); video.src = S.url; video.load(); }
function measure() {   // loadedmetadata 뒤에 부른다. 열 수 없는 영상이면 false
  S.dur = video.duration; S.W = video.videoWidth; S.H = video.videoHeight; S.fps = 0;
  return !!S.W && isFinite(S.dur);
}
async function probeFps(busyChanged = () => {}) {   // 잠깐 소리 없이 재생해 프레임 간격을 잰다. 못 재면 30으로 본다.
  if (S.fps) return S.fps;
  if (!video.requestVideoFrameCallback || S.busy) return (S.fps = 30);
  S.busy = 'probe'; busyChanged();
  const was = video.muted, ts = []; video.muted = true;
  try {
    await new Promise(res => {
      const to = setTimeout(res, 2500);
      const cb = (n, m) => { ts.push(m.mediaTime); if (ts.length < 16) video.requestVideoFrameCallback(cb); else { clearTimeout(to); res(); } };
      video.requestVideoFrameCallback(cb);
      video.play().catch(res);
    });
  } catch (e) {}
  video.pause(); video.muted = was;
  const d = ts.slice(1).map((t, i) => t - ts[i]).filter(x => x > 0.002).sort((a, b) => a - b);
  S.fps = d.length >= 4 ? Math.min(120, Math.max(10, 1 / d[d.length >> 1])) : 30;
  S.busy = null; await seekTo(0); busyChanged();
  return S.fps;
}

/* ---------- 사진 불러오기 ----------
   사진은 원본 크기 그대로 캔버스(S.photo)에 풀어 두고, 시각 0의 화면 하나로 다룬다. 길이(S.dur)는 구간 계산이 그대로 돌게 하려고 1로 둔다 */
const PHOTO_MAX = 40e6, SIDE_MAX = 16384;   // 이보다 큰 사진은 줄여서 연다(휴대폰 메모리). 4천만 화소면 원본과 저장본에 약 320MB를 쓴다
const PHOTO_EXT = /\.(jpe?g|jfif|png|webp|avif|gif|bmp|hei[cf]|hif)$/i, VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|3gp)$/i;
function kindOf(f) {   // 'photo', 'video', 모르면 ''. 윈도우는 HEIC의 종류를 알려 주지 않아 이름도 본다
  if (/^image\//.test(f.type) || PHOTO_EXT.test(f.name)) return 'photo';
  return /^video\//.test(f.type) || VIDEO_EXT.test(f.name) || (!f.type && !/\.[^.]+$/.test(f.name)) ? 'video' : '';
}
const trouble = (say, e) => Object.assign(new Error(say, { cause: e }), { say });   // say: 화면에 그대로 보여 줄 글
async function isHeic(f) { const s = String.fromCharCode(...new Uint8Array(await f.slice(4, 12).arrayBuffer())); return /^ftyp(hei[cxms]|hev[cx]|mif1|msf1)/.test(s); }
let heifLib = null;
function loadHeif() {   // 2MB라서 HEIC 사진을 처음 열 때만 불러온다. 이 폴더 안의 파일이다
  return heifLib || (heifLib = new Promise((ok, no) => {
    const s = document.createElement('script'); s.src = 'vendor/libheif.js'; s.onerror = no;
    s.onload = async () => { try { const L = window.libheif; ok(typeof L === 'function' ? await L() : L); } catch (e) { no(e); } };
    document.head.appendChild(s);
  }).catch(e => { heifLib = null; throw e; }));
}
async function decodeHeic(f) {   // 돌려 찍은 방향은 라이브러리가 파일 속 정보대로 맞춰 준다
  const L = await loadHeif(), list = new L.HeifDecoder().decode(new Uint8Array(await f.arrayBuffer())); if (!list.length) throw new Error('no image');
  const q = list.find(i => i.is_primary && i.is_primary()) || list[0], w = q.get_width(), h = q.get_height(), d = new ImageData(w, h);
  try { await new Promise((ok, no) => q.display(d, r => r ? ok() : no(new Error('decode')))); } finally { for (const i of list) if (i.free) i.free(); }
  return createImageBitmap(d);
}
async function openPhoto(f) {   // 못 열면 e.say에 까닭을 담아 던진다. 그때는 열려 있던 것을 그대로 둔다
  if (S.busy) return; S.busy = 'open';
  try {
    let b = null;
    try { b = await createImageBitmap(f, { imageOrientation: 'from-image' }); }
    catch (e) {
      if (!(await isHeic(f).catch(() => false))) throw trouble('이 사진은 열 수 없습니다. 파일이 깨졌거나 모르는 형식입니다. JPG나 PNG로 바꿔서 다시 넣어 주세요.', e);
      try { b = await decodeHeic(f); } catch (e2) { throw trouble('이 HEIC 사진은 열지 못했습니다. JPG로 바꿔서 다시 넣어 주세요.', e2); }
    }
    const k = Math.min(1, Math.sqrt(PHOTO_MAX / (b.width * b.height)), SIDE_MAX / Math.max(b.width, b.height)), W = Math.max(1, Math.round(b.width * k)), H = Math.max(1, Math.round(b.height * k));
    const [c, g] = sheet(W, H);
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.imageSmoothingQuality = 'high'; g.drawImage(b, 0, 0, W, H); b.close();   // 투명한 곳은 흰색으로 채운다. 비워 두면 투명한 곳에 숨은 원본 색이 남는다
    whole(g);
    reset(f); video.removeAttribute('src'); video.load();
    Object.assign(S, { photo: c, W, H, dur: 1, hold: 1, fps: 30, note: k < 1 ? '사진이 아주 커서 크기를 줄여 열었습니다.' : /gif$/i.test(f.type || f.name) ? '움직이는 사진은 첫 장면만 저장됩니다.' : '' }); pic = c;
  } finally { S.busy = null; }
}
function sheet(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d', { alpha: false }); if (!g) throw trouble('사진이 너무 커서 이 기기에서 다룰 수 없습니다. 크기를 줄여서 다시 넣어 주세요.'); return [c, g]; }
function whole(g) { if (g.getImageData(0, 0, 1, 1).data[3] !== 255) throw trouble('사진이 너무 커서 이 기기에서 다룰 수 없습니다. 크기를 줄여서 다시 넣어 주세요.'); }   // 메모리가 모자라면 오류 없이 빈 캔버스가 된다

/* ---------- 분석용 화면: 보고 싶은 시각의 프레임을 불러 두고 stamp로 그려 쓴다 ----------
   <video>를 옮겨 다니면 한 번 옮길 때마다 앞의 키프레임부터 다시 풀어 매우 느리다. 그래서 파일을 앞에서부터 차례로 풀어 쓴다(Reader).
   그 방식이 안 되는 영상이나 브라우저에서는 <video>를 옮기는 옛 방식을 쓴다. 시각은 두 방식 모두 <video>의 시계다 */
let eyeT = 0, reader = null;
// 지금 프레임의 한 부분을 캔버스에 그린다. 중간 캔버스에 옮겼다가 줄이면 픽셀이 달라져 검출 결과가 흔들리므로 프레임에서 바로 그린다
const stamp = (g, ...a) => {
  if (S.photo) { const q = g.imageSmoothingQuality; g.imageSmoothingQuality = 'high'; g.drawImage(S.photo, ...a); g.imageSmoothingQuality = q; }   // 화소가 많은 사진을 거칠게 줄이면 작은 얼굴이 뭉개진다
  else if (reader) reader.draw(g, ...a); else g.drawImage(video, ...a);
};
const clock = { read: 0, find: 0 };
async function show(t) {
  if (S.photo) { eyeT = 0; return; }
  t = Math.min(Math.max(0, t), Math.max(0, S.dur - 0.001)); const t0 = performance.now();
  if (reader) {
    let ok = false; try { ok = await reader.at(t); } catch (e) { console.warn('차례로 읽기를 멈추고 옛 방식으로 바꿉니다:', e); }
    if (!ok) { await closeReader(); }
  }
  if (!reader) await seekTo(t);
  eyeT = t; clock.read += performance.now() - t0;
}
async function closeReader() { const r = reader; reader = null; pic = video; if (r) await r.close(); }
async function openReader() {
  await closeReader(); const M = window.Mediabunny; if (!M || !window.VideoDecoder || S.noFast) return;
  const input = new M.Input({ source: new M.BlobSource(S.file), formats: M.ALL_FORMATS });
  try {
    const vt = await input.getPrimaryVideoTrack(); if (!vt || !(await vt.canDecode())) return;
    const first = await firstFrameTime(); if (first == null) return;
    const begin = await vt.getFirstTimestamp(), shift = first - begin, sink = new M.VideoSampleSink(vt), warm = new Map(); let ranges = [];
    const c = document.createElement('canvas'); c.width = S.W; c.height = S.H; const g = c.getContext('2d', { alpha: false });
    let it = null, cur = null, nxt = null;
    const next = async () => { const q = await it.next(); return q.done ? null : q.value; };
    const stop = async () => { if (cur) cur.close(); if (nxt) nxt.close(); cur = nxt = null; if (it) { const i = it; it = null; await i.return(); } };
    const move = async t => {   // t에 보이는 프레임을 cur로
      const x = Math.max(begin, t - shift + 0.0002);
      if (!cur || x < cur.timestamp || x > cur.timestamp + 2.5) { await stop(); it = sink.samples(x); cur = await next(); if (cur) nxt = await next(); }
      while (nxt && nxt.timestamp <= x) { cur.close(); cur = nxt; nxt = await next(); }
      return !!cur && cur.timestamp <= x + 0.0005;
    };
    const small = () => { sctx.clearRect(0, 0, 32, 18); cur.draw(sctx, 0, 0, 32, 18); return sctx.getImageData(0, 0, 32, 18).data; };
    reader = {
      at: move,
      draw: (q, ...a) => cur.draw(q, ...a),
      preview: () => { cur.draw(g, 0, 0, S.W, S.H); pic = c; },   // 분석하는 동안 화면에 보여 줄 때만
      thumb: small,
      // 전환을 찾을 때는 좁은 구간을 여러 번 오간다. 그 구간의 작은 화면을 한 번에 모아 두고 거기서 꺼내 쓴다
      warm: async (a, b) => {
        if (ranges.some(([p, q]) => a >= p - 1e-6 && b <= q + 1e-6)) return;
        if (!(await move(a))) return; if (warm.size > 400) { warm.clear(); ranges = []; }
        for (;;) { if (!warm.has(cur.timestamp)) warm.set(cur.timestamp, small()); if (!nxt || nxt.timestamp > b - shift + 0.0002) break; cur.close(); cur = nxt; nxt = await next(); }
        ranges.push([a, b]);
      },
      kept: t => { if (!ranges.some(([p, q]) => t >= p - 1e-6 && t <= q + 1e-6)) return null; let best = null; for (const k of warm.keys()) if (k <= t - shift + 0.0002 && (best == null || k > best)) best = k; return best == null ? null : warm.get(best); },
      close: async () => { try { await stop(); } catch (e) {} if (input.dispose) input.dispose(); },
    };
  } catch (e) { console.warn('차례로 읽기를 쓸 수 없습니다:', e); await closeReader(); }
}

/* ---------- 얼굴 검출: 전체 화면 + 겹치는 타일로 작은 얼굴까지 ---------- */
const slots = [];   // 영역마다 자기 캔버스를 써서, 앞 영역의 답을 기다리는 동안 다음 영역을 미리 보낸다
function slot(i) { if (!slots[i]) { const c = document.createElement('canvas'); c.width = c.height = 512; slots[i] = [c, c.getContext('2d')]; } return slots[i]; }
function regions(mode) {
  const W = S.W, H = S.H, R = [{ x: 0, y: 0, w: W, h: H }];
  if (mode === 'fast' && !S.photo) return R;
  const s = Math.min(W, H), long = Math.max(W, H);
  if (long > s * 1.15) {
    const n = Math.max(2, Math.ceil(long / s * 1.5));
    for (let i = 0; i < n; i++) { const o = (long - s) * i / (n - 1); R.push(W >= H ? { x: o, y: 0, w: s, h: s } : { x: 0, y: o, w: s, h: s }); }
  }
  // 사진은 한 장뿐이라 다시 볼 기회가 없고 화소도 많다. 단체 사진의 작은 얼굴까지 보도록 영상보다 잘게 나눈다
  for (const z of S.photo ? { fast: [0.6], normal: [0.6, 0.35], fine: [0.6, 0.35, 0.22] }[mode] : mode === 'fine' ? [0.6] : []) {
    const s2 = s * z, st = s2 * 0.6; if (S.photo && s2 < 200) break;   // 이보다 작게 자르면 늘려 볼 뿐 새로 보이는 것이 없다
    const cols = Math.ceil((W - s2) / st) + 1, rows = Math.ceil((H - s2) / st) + 1;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++)
      R.push({ x: cols > 1 ? (W - s2) * c / (cols - 1) : 0, y: rows > 1 ? (H - s2) * r / (rows - 1) : 0, w: s2, h: s2 });
  }
  return R;
}
async function detectRegion(r, minConf, n = 0) {
  // S.memo는 점검용: 같은 장면·같은 영역의 검출 결과를 기억해 두고 다시 돌릴 때 재사용한다(평소에는 없음)
  const key = S.memo && [eyeT.toFixed(2), Math.round(r.x), Math.round(r.y), Math.round(r.w)].join('|');
  let raw = key && S.memo[key];
  if (!raw) {
    const k = 512 / Math.max(r.w, r.h);
    const [tile, tctx] = slot(n); tctx.fillStyle = '#000'; tctx.fillRect(0, 0, 512, 512);
    stamp(tctx, r.x, r.y, r.w, r.h, 0, 0, r.w * k, r.h * k);
    const dets = await faceapi.detectAllFaces(tile, new faceapi.SsdMobilenetv1Options({ minConfidence: S.memo ? 0.15 : minConf, maxResults: 100 }));
    raw = dets.map(d => ({ x: r.x + d.box.x / k, y: r.y + d.box.y / k, w: d.box.width / k, h: d.box.height / k, s: d.score }))
      .filter(b => b.w > 3 && b.h > 3);
    if (key) S.memo[key] = raw;
  }
  return raw.filter(b => b.s >= minConf).map(b => Object.assign({}, b));
}
const inter = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const iou = (a, b) => { const i = inter(a, b); return i / (a.w * a.h + b.w * b.h - i || 1); };
async function poseRegion(r, n = 0) {   // 한 영역에서 최대 6명의 관절을 찾아 머리 상자(얼굴 크기 기준)로 바꾼다
  const key = S.memo && ['p', eyeT.toFixed(2), Math.round(r.x), Math.round(r.y), Math.round(r.w)].join('|');
  let raw = key && S.memo[key];
  if (!raw) {
    const k = 512 / Math.max(r.w, r.h), tf = faceapi.tf, u = 512 / k;
    const [tile, tctx] = slot(n); tctx.fillStyle = '#000'; tctx.fillRect(0, 0, 512, 512);
    stamp(tctx, r.x, r.y, r.w, r.h, 0, 0, r.w * k, r.h * k);
    const inp = tf.tidy(() => tf.cast(tf.expandDims(tf.browser.fromPixels(tile), 0), 'int32'));
    const res = poseModel.execute(inp), d = await res.data(); inp.dispose(); res.dispose();
    raw = [];
    for (let p = 0; p < 6; p++) {
      const o = p * 56, ps = d[o + 55]; if (ps < 0.1) continue;
      const kp = i => ({ x: r.x + d[o + i * 3 + 1] * u, y: r.y + d[o + i * 3] * u, s: d[o + i * 3 + 2] });
      const hk = [0, 1, 2, 3, 4].map(kp).filter(q => q.s >= 0.3); if (hk.length < 3) continue;   // 코·눈·귀 중 셋 이상 보여야 머리로 본다
      const cx = hk.reduce((a, q) => a + q.x, 0) / hk.length, cy = hk.reduce((a, q) => a + q.y, 0) / hk.length, ks = hk.reduce((a, q) => a + q.s, 0) / hk.length;
      const le = kp(3), re = kp(4), ls = kp(5), rs = kp(6);
      const earD = le.s >= 0.3 && re.s >= 0.3 ? Math.hypot(le.x - re.x, le.y - re.y) : 0;
      const shD = ls.s >= 0.3 && rs.s >= 0.3 ? Math.hypot(ls.x - rs.x, ls.y - rs.y) : 0;
      const f = Math.max(1.3 * earD, 0.72 * shD, 0.14 * (d[o + 53] - d[o + 51]) * u) / 1.4;   // 귀 간격·어깨 너비·키에서 머리 크기를 어림
      const wr = [kp(9), kp(10)].filter(q => q.s >= 0.3).map(q => [Math.round(q.x), Math.round(q.y)]);   // 손목: 손을 얼굴로 본 오탐을 거를 때 쓴다
      if (f > 3) raw.push({ x: cx - f / 2, y: cy - f / 2, w: f, h: f, s: ks, ps, p: 1, wr });
    }
    if (key) S.memo[key] = raw;
  }
  // 자세로 어림한 머리는 실제보다 작게 나오는 편(특히 앉은 사람)이라 30% 키운다
  return raw.filter(b => b.ps >= 0.12 && b.s >= 0.33).map(b => Object.assign({}, b, { x: b.x - b.w * 0.15, y: b.y - b.h * 0.15, w: b.w * 1.3, h: b.h * 1.3 }));
}
function poseTiles(R) {   // 자세는 정사각 타일(없으면 전체 화면)에서 찾는다. 한 번에 6명까지만 보므로 사람이 많은 사진은 작은 타일도 모두 본다
  const sq = R.filter((r, i) => i > 0 && r.w === r.h && (S.photo || Math.abs(r.w - Math.min(S.W, S.H)) < 1));
  return sq.length ? sq : [R[0]];
}
function cutBy(r, d) {   // 타일 끝에 걸려 잘린 얼굴인가. 옆 타일이나 더 큰 타일에서 온전히 보이므로 그쪽 상자를 먼저 쓴다. 그쪽에서 못 봤을 때를 위해 버리지는 않는다
  const e = r.w * 0.01; return (r.x > 1 && d.x < r.x + e) || (r.y > 1 && d.y < r.y + e) || (r.x + r.w < S.W - 1 && d.x + d.w > r.x + r.w - e) || (r.y + r.h < S.H - 1 && d.y + d.h > r.y + r.h - e);
}
let tell = null;   // 사진 분석의 진행 상황을 알리는 함수
async function sweep(R, look) {   // 모든 영역을 본다. 사진은 영역이 많아서 넷씩 나눠 보고, 그 사이에 멈출 수 있다
  if (!S.photo) return [].concat(...await Promise.all(R.map(look)));
  const out = [];
  for (let i = 0; i < R.length && !S.cancel; i += 4) { const q = R.slice(i, i + 4); out.push(...await Promise.all(q.map(look))); if (tell) tell(q.length); }
  return [].concat(...out);
}
async function detectFrame(mode, minConf, light) {   // light: 자세 모델만 쓴다. 계산이 절반 아래로 줄지만 얼굴 상자가 없어 혼자서는 덜 정확하다
  const R = regions(mode), t0 = performance.now();
  let all = light ? [] : await sweep(R, async (r, i) => { const L = await detectRegion(r, minConf, i); if (S.photo) for (const d of L) d.cut = cutBy(r, d); return L; });
  if (poseModel && opt.finder === 'head') {
    all = all.concat(await sweep(poseTiles(R), poseRegion));
  }
  clock.find += performance.now() - t0;
  const rank = d => d.p || d.cut ? d.s : d.s + 1;
  all.sort((a, b) => rank(b) - rank(a));   // 같은 머리가 둘 다 잡히면 얼굴 검출 상자를 쓴다
  // 손을 머리로 본 착각 골라내기: 더 확실한 사람의 손목 바로 옆에 잡힌 약한 자세 머리, 자세 확인이 없는 얼굴
  const poses = all.filter(d => d.p);
  const atWrist = (d, min) => poses.some(q => q !== d && q.ps >= min && (q.wr || []).some(w => Math.hypot(d.x + d.w / 2 - w[0], d.y + d.h / 2 - w[1]) < 0.8 * Math.max(d.w, d.h)));
  for (const d of poses) if (d.ps < 0.25 && atWrist(d, Math.max(0.3, 2 * d.ps))) d.sus = 1;
  const keep = [];
  for (const d of all) {
    const k = keep.find(k => iou(k, d) > 0.3 || inter(k, d) / Math.min(k.w * k.h, d.w * d.h) > 0.6
      || Math.hypot(k.x + k.w / 2 - d.x - d.w / 2, k.y + k.h / 2 - d.y - d.h / 2) < 0.6 * Math.max(k.w, k.h, d.w, d.h));
    if (k && S.photo) { k.hits = (k.hits || 1) + 1; if (d.p && k.p) k.ps = Math.max(k.ps, d.ps); }   // 여러 타일에서 거듭 보였는지. 사진을 거를 때 쓴다
    if (!k) { if (d.p && !d.sus) d.ag = 1; keep.push(d); }
    else if (d.p && !d.sus) k.ag = 1;   // 얼굴 검출과 자세 모델이 같은 자리를 머리로 봤다는 표시
  }
  for (const d of keep) if (!d.p && !d.ag && atWrist(d, 0)) d.sus = 1;
  return keep;   // 의심스러운 자리도 버리지 않고 표시만 한다. 끝에서 '걸러낸 후보'로 보내 사람이 확인할 수 있게 한다
}

/* ---------- 장면 전환 찾기: 사람 기록이 다른 장면으로 이어지지 않게 한다 ---------- */
const sc = document.createElement('canvas'); sc.width = 32; sc.height = 18;
const sctx = sc.getContext('2d', { willReadFrequently: true }); sctx.imageSmoothingQuality = 'high';
function thumb() { if (reader) return reader.thumb(); sctx.drawImage(video, 0, 0, 32, 18); return sctx.getImageData(0, 0, 32, 18).data; }
function unlike(a, b) { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / (a.length / 4 * 3 * 255); }
const thumbAt = async t => { const k = reader && reader.kept(t); if (k) return k; await show(t); return thumb(); };
const CUT_MIN = 0.045;   // 화면이 이만큼(0~1) 달라졌을 때만 전환인지 자세히 본다
async function findCuts(lo, tl, hi, th, out) {   // 두 표본 사이에서 화면이 한 프레임 만에 바뀐 순간을 이분법으로 찾는다
  if (unlike(tl, th) < CUT_MIN || out.length > 6) return out;
  const f = 1 / (S.fps || 30), t0 = lo, a0 = tl, t1 = hi, a1 = th;
  if (reader) await reader.warm(Math.max(0, lo - f), Math.min(S.dur, hi + 0.15));
  while (hi - lo > 1.05 * f) { const m = (lo + hi) / 2, tm = await thumbAt(m); if (unlike(tl, tm) > unlike(tm, th)) { hi = m; th = tm; } else { lo = m; tl = tm; } }
  const jump = unlike(tl, th); if (jump < CUT_MIN) return out;
  const near = Math.max(lo - f > 0 ? unlike(await thumbAt(lo - f), tl) : 0, hi + f < S.dur ? unlike(th, await thumbAt(hi + f)) : 0);
  const stays = hi + 0.15 < S.dur ? unlike(tl, await thumbAt(hi + 0.15)) : jump;   // 플래시처럼 곧 되돌아오면 전환이 아니다
  if (!(jump > 1.8 * near && (jump > 0.09 || jump > 4 * near + 0.01) && stays > 0.6 * jump)) return out;   // 번짐 효과나 빠른 카메라는 앞뒤 프레임도 함께 변한다
  let x = lo, y = hi; while (y - x > 0.004) { const m = (x + y) / 2, tm = await thumbAt(m); if (unlike(tm, th) < unlike(tm, tl)) y = m; else x = m; }
  if (lo - t0 > 1.5 * f) await findCuts(t0, a0, lo, tl, out);
  out.push(x);   // 새 장면 첫 프레임의 시작 직전
  if (t1 - hi > 1.5 * f) await findCuts(hi, th, t1, a1, out);
  return out;
}
function sceneOf(t) { const c = S.scenes; let lo = 0, hi = c.length; while (lo < hi) { const m = (lo + hi) >> 1; if (c[m] <= t) lo = m + 1; else hi = m; } return lo; }
const sceneSpan = i => [i ? S.scenes[i - 1] : 0, i < S.scenes.length ? S.scenes[i] : S.dur];

/* ---------- 따라가기: 얼굴이 안 잡히는 동안에도 머리 무늬를 따라간다 ---------- */
const wc = document.createElement('canvas'), wctx = wc.getContext('2d', { willReadFrequently: true });
let F = null;   // 지금 장면을 줄여서 한 번만 읽어 둔 픽셀
function grabFrame() {
  const k = Math.min(1, 960 / S.W), w = Math.round(S.W * k), h = Math.round(S.H * k);
  if (wc.width !== w || wc.height !== h) { wc.width = w; wc.height = h; }
  stamp(wctx, 0, 0, w, h);
  F = { d: wctx.getImageData(0, 0, w, h).data, w, h, k };
}
const past = new Map();   // 거슬러 올라가며 볼 때 같은 화면을 여러 사람이 다시 쓴다. 메모리를 아끼려고 최근 32장만 둔다
async function frameAt(t) {
  const k = t.toFixed(4); if (past.has(k)) { F = past.get(k); past.delete(k); past.set(k, F); return; }
  await show(t); grabFrame(); past.set(k, F); if (past.size > 32) past.delete(past.keys().next().value);
}
function sampleGray(r, n) {
  const g = new Float32Array(n * n), { d, w, h, k } = F;
  for (let j = 0; j < n; j++) {
    const y = Math.floor((r.y + (j + 0.5) / n * r.h) * k);
    for (let i = 0; i < n; i++) {
      const x = Math.floor((r.x + (i + 0.5) / n * r.w) * k);
      if (x < 0 || y < 0 || x >= w || y >= h) { g[j * n + i] = 128; continue; }
      const o = (y * w + x) * 4; g[j * n + i] = 0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2];
    }
  }
  return g;
}
// 따라가기용 무늬는 머리 한가운데만 쓴다. 가장자리(배경)까지 넣으면 사람이 떠난 뒤에도 배경에 붙어 버린다
function tplBox(b) { const s = Math.max(b.w, b.h); return { x: b.x + b.w / 2 - s / 2, y: b.y + b.h / 2 - s * 0.55, w: s, h: s }; }
function makeTpl(b) {
  const g = sampleGray(tplBox(b), 24); let m = 0, q = 0;
  for (let i = 0; i < g.length; i++) m += g[i]; m /= g.length;
  for (let i = 0; i < g.length; i++) { g[i] -= m; q += g[i] * g[i]; }
  return { g, norm: Math.sqrt(q) };
}
function coast(l, tpl) {   // 직전 머리(l)의 무늬와 가장 닮은 자리를 주변(머리 크기의 0.75배 거리)에서 찾는다
  const hb = tplBox(l), R = 60, TP = 24, M = 18, tg = tpl.g;
  if (tpl.norm < 24 * 6) return null;   // 무늬가 거의 없으면 따라갈 수 없다
  const sr = { x: hb.x - hb.w * 0.75, y: hb.y - hb.h * 0.75, w: hb.w * 2.5, h: hb.h * 2.5 };
  const g = sampleGray(sr, R); let best = -1, bx = M, by = M;
  for (let dy = 0; dy <= 2 * M; dy++) for (let dx = 0; dx <= 2 * M; dx++) {
    let sum = 0, sq = 0, c = 0;
    for (let j = 0; j < TP; j++) {
      const row = (dy + j) * R + dx, tr = j * TP;
      for (let i = 0; i < TP; i++) { const v = g[row + i]; sum += v; sq += v * v; c += v * tg[tr + i]; }
    }
    const vw = sq - sum * sum / (TP * TP); if (vw < 1) continue;
    const ncc = c / (Math.sqrt(vw) * tpl.norm) - 0.003 * Math.hypot(dx - M, dy - M);
    if (ncc > best) { best = ncc; bx = dx; by = dy; }
  }
  if (best < 0.68) return null;
  const cell = sr.w / R;
  return { x: l.x + (bx - M) * cell, y: l.y + (by - M) * cell, w: l.w, h: l.h, s: best };
}
function grabSig(b) {   // 머리 바로 아래 몸통(옷)의 색 분포. 같은 사람인지 볼 때 쓴다
  const r = { x: b.x - 0.3 * b.w, y: b.y + 1.6 * b.h, w: 1.6 * b.w, h: 2.0 * b.h }, n = 16, hst = new Float32Array(28), { d, w, h, k } = F;
  let c = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = Math.floor((r.x + (i + 0.5) / n * r.w) * k), y = Math.floor((r.y + (j + 0.5) / n * r.h) * k);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const o = (y * w + x) * 4, R = d[o] / 255, G = d[o + 1] / 255, B = d[o + 2] / 255, mx = Math.max(R, G, B), mn = Math.min(R, G, B), sat = mx ? (mx - mn) / mx : 0;
    let bin;
    if (sat < 0.2 || mx < 0.15) bin = 24 + Math.min(3, Math.floor(mx * 4));
    else {
      let hh = mx === R ? (G - B) / (mx - mn) : mx === G ? (B - R) / (mx - mn) + 2 : (R - G) / (mx - mn) + 4; if (hh < 0) hh += 6;
      bin = Math.min(7, Math.floor(hh / 6 * 8)) * 3 + (sat < 0.45 ? 0 : sat < 0.7 ? 1 : 2);
    }
    hst[bin]++; c++;
  }
  if (c) for (let i = 0; i < 28; i++) hst[i] /= c;
  return hst;
}
const mixSig = (a, b, w) => a.map((v, i) => v * (1 - w) + b[i] * w);
const simSig = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.min(a[i], b[i]); return s; };

/* ---------- 궤적 묶기 ---------- */
function ahead(k, t) {   // 직전까지 움직이던 방향과 속도로, 지금쯤 있을 자리를 어림한다. 서로 지나칠 때 옆 사람에게 옮겨붙는 것을 줄인다
  const p = k.pts, a = p[p.length - 1]; let j = p.length - 1;
  while (j > 0 && a.t - p[j].t < 0.35 && p[j].t - p[j - 1].t < 0.45) j--;
  const dt = a.t - p[j].t; if (dt < 0.1) return a;
  const sz = Math.max(a.w, a.h), u = 0.7 * Math.min(t - a.t, 0.4) / dt, lim = v => Math.max(-0.8 * sz, Math.min(0.8 * sz, v));
  return { x: a.x + lim((a.x + a.w / 2 - p[j].x - p[j].w / 2) * u), y: a.y + lim((a.y + a.h / 2 - p[j].y - p[j].h / 2) * u), w: a.w, h: a.h };
}
function assign(t, dets) {
  // 한두 번 스친 기록은 0.45초만 기다린다. 오래 살려 두면 나중에 지나가는 남의 머리를 가로챈다
  const now = sceneOf(t), active = S.tracks.filter(k => k.sc === now && t - k.pts[k.pts.length - 1].t <= (k.nDet * S.step < SURE_TIME ? Math.max(0.45, 1.6 * S.step) : MAXGAP));
  const pairs = [];
  if (F) for (const d of dets) d.sig = grabSig(d);
  active.forEach((k, ai) => {
    const l = k.pts[k.pts.length - 1], g = ahead(k, t);
    dets.forEach((d, di) => {
      const i = Math.max(iou(l, d), iou(g, d)), far = b => Math.hypot(b.x + b.w / 2 - d.x - d.w / 2, b.y + b.h / 2 - d.y - d.h / 2) / Math.max(b.w, b.h, d.w, d.h);
      const cd = Math.min(far(l), far(g));
      const sizeOk = Math.max(l.w, d.w) / Math.min(l.w, d.w) < 2.5;
      const reach = Math.min(1.8, 0.6 + 6 * (t - l.t));   // 한 장면 사이에 움직일 수 있는 거리(머리 크기 기준). 간격이 짧으면 좁게 본다
      const geo = i > 0.05 ? 1 + i : (cd < reach && sizeOk ? 1 - cd / reach : -1);
      // 자세 확인이 없는 얼굴이 갑자기 1.8배 넘게 커지거나 작아지면 의자·옷 무늬일 때가 많다. 그쪽으로 옮겨 붙지 않는다
      const R0 = Math.max(l.w, l.h), R1 = Math.max(d.w, d.h);
      if (!d.p && !d.ag && !l.p && Math.max(R0, R1) / Math.min(R0, R1) > 1.8) return;
      if (d.sus && i < 0.3) return;                        // 손으로 의심되는 자리로는 옮겨 가지 않는다
      if (geo <= 0) return;
      const sim = k.sigM && d.sig ? simSig(k.sigM, d.sig) : 0.6;   // 옷·머리 색이 닮았는지: 서로 지나칠 때 사람이 바뀌는 것을 막는다
      if (k.nDet >= 3 && sim < 0.35 && i < 0.3) return;   // 옷 색이 전혀 다르면 다른 사람. 단, 머리 자리가 겹치면(앞사람에 가린 경우) 같은 사람으로 본다
      // 방금까지 꾸준히 잡히던 사람이 먼저다. 한동안 안 보였거나 한두 번 스친 기록이 남의 머리를 가로채지 못하게 한다
      const stale = 0.6 * Math.max(0, t - k.lastDet - S.step) + (k.nDet * S.step < SURE_TIME ? 0.5 : 0);
      pairs.push([geo + 1.5 * (sim - 0.6) - 0.6 * Math.min(1.5, far(g)) - stale, ai, di]);
    });
  });
  pairs.sort((a, b) => b[0] - a[0]);
  const usedA = new Set(), usedD = new Set();
  for (const [, ai, di] of pairs) {
    if (usedA.has(ai) || usedD.has(di)) continue;
    usedA.add(ai); usedD.add(di); addPoint(active[ai], t, dets[di]);
  }
  const follow = +opt.follow;
  active.forEach((k, ai) => {     // 이번 장면에서 얼굴이 안 잡힌 사람은 머리 무늬로 따라간다
    if (usedA.has(ai) || !follow || k.lost || !k.tpl || !F || t - k.lastDet > follow) return;
    if (k.nDet * S.step < SURE_TIME || (k.sus || 0) * 2 > k.nDet) return;   // 잠깐 스친 자리는 따라가지 않는다(배경에 붙어 멈춘 가림이 된다)
    const l = k.pts[k.pts.length - 1];
    const b = t - l.t <= S.step * 1.6 + 0.02 ? coast(l, k.tpl) : null;
    if (!b || b.x + b.w / 2 < 0 || b.y + b.h / 2 < 0 || b.x + b.w / 2 > S.W || b.y + b.h / 2 > S.H || dets.some(d => iou(d, b) > 0.4)
      // 따라간 자리가 방금 잡힌 다른 머리의 바로 아래(몸통 자리)면 옷 무늬에 붙은 것이므로 그만둔다
      || dets.some(d => Math.abs(b.x + b.w / 2 - d.x - d.w / 2) < 1.2 * d.w && b.y + b.h / 2 > d.y + d.h && b.y + b.h / 2 - d.y - d.h < 5 * d.h)) { k.lost = true; return; }
    // 머리 아래 옷 색이 그 사람과 다르면 사람은 떠나고 자리만 남은 것이므로 그만둔다
    if (k.nDet >= 3 && k.sigM && simSig(k.sigM, grabSig(b)) < 0.45) { k.lost = true; return; }
    k.pts.push({ t, x: b.x, y: b.y, w: b.w, h: b.h, s: b.s, c: 1 });   // 무늬는 마지막으로 확실히 잡힌 머리 그대로 둔다(따라가며 갱신하면 배경에 물든다)
  });
  dets.forEach((d, di) => {
    if (usedD.has(di)) return;
    const k = { id: S.nextId++, pts: [], masked: true, best: 0, bestT: t, thumb: null, parts: 1, nDet: 0, sc: now };
    S.tracks.push(k); addPoint(k, t, d);
  });
}
function addPoint(k, t, d) {
  k.pts.push({ t, x: d.x, y: d.y, w: d.w, h: d.h, s: d.s });
  k.lastDet = t; k.lost = false; k.nDet++;
  if (!d.p && d.s > (k.bestF || 0)) k.bestF = d.s;
  if (d.ag) k.agree = (k.agree || 0) + 1;
  if (d.sus) k.sus = (k.sus || 0) + 1;
  k.pts[k.pts.length - 1].p = d.p ? 1 : 0;
  if (F) {
    k.tpl = makeTpl(d); const sg = d.sig || grabSig(d);
    k.sigM = k.sigM ? mixSig(k.sigM, sg, 1 / k.nDet) : sg;
  }
  if (d.s > k.best) {           // 가장 또렷하게 잡힌 순간을 목록용 작은 그림으로 남긴다
    k.best = d.s; k.bestT = t;
    const c = k.thumb || (k.thumb = document.createElement('canvas')); c.width = c.height = 88;
    const s = Math.max(d.w, d.h) * 1.4, cx = d.x + d.w / 2, cy = d.y + d.h / 2;
    const g = c.getContext('2d'); g.fillStyle = '#222'; g.fillRect(0, 0, 88, 88);
    const v = visible({ x: cx - s / 2, y: cy - s / 2, w: s, h: s }), q = 88 / s; if (v) stamp(g, v.x, v.y, v.w, v.h, (v.x - cx + s / 2) * q, (v.y - cy + s / 2) * q, v.w * q, v.h * q);
  }
}
function glide(p, i, dir, t) {   // 궤적 끝에서 조금 더 유지할 때 멈춰 있지 않고 움직이던 방향으로 이어 간다
  const a = p[i]; let j = i;
  while (p[j + dir] && Math.abs(p[j + dir].t - a.t) <= 0.4 && Math.abs(p[j].t - a.t) < 0.15) j += dir;
  const dt = p[j].t - a.t; if (!dt) return a;
  const sz = Math.max(a.w, a.h), k = (t - a.t) / dt, lim = 0.4 * sz, c = v => Math.max(-lim, Math.min(lim, v));
  if (Math.hypot(p[j].x + p[j].w / 2 - a.x - a.w / 2, p[j].y + p[j].h / 2 - a.y - a.h / 2) / sz / Math.abs(dt) > 3) return a;   // 갑자기 튄 움직임은 이어 가지 않는다
  return { x: a.x + c((p[j].x + p[j].w / 2 - a.x - a.w / 2) * k), y: a.y + c((p[j].y + p[j].h / 2 - a.y - a.h / 2) * k), w: a.w, h: a.h };
}
function boxAt(k, t) {
  const p = k.pts, n = p.length, H = S.hold;
  if (S.scenes.length && sceneOf(t) !== k.sc) return null;   // 다른 장면에는 절대 그리지 않는다
  if (t <= p[0].t) return t >= p[0].t - H ? glide(p, 0, 1, t) : null;
  if (t >= p[n - 1].t) return t <= p[n - 1].t + H ? glide(p, n - 1, -1, t) : null;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (p[m].t <= t) lo = m; else hi = m; }
  const a = p[lo], b = p[hi], u = (t - a.t) / (b.t - a.t || 1);
  if (b.t - a.t > MAXGAP + 0.01 && !b.bridge) return t <= a.t + H ? glide(p, lo, -1, t) : t >= b.t - H ? glide(p, hi, 1, t) : null;   // 이어 붙였지만 사이가 먼 구간은 비워 둔다
  return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, w: a.w + (b.w - a.w) * u, h: a.h + (b.h - a.h) * u };
}
/* 구간 모델: 사람이 화면에 나온 구간(segments)을 자른 자리(cuts)로 더 나눈 것이 블록이고, 블록마다 따로 끌 수 있다(offs).
   두 번 나온 사람의 한 번만, 또는 한가운데 몇 초만 끄는 것이 모두 '자르고 끄기'로 된다 */
const inRange = (k, t) => !(k.offs || []).some(([a, b]) => t >= a && t < b);
function segments(k) {   // 자르기 전, 가림이 이어지는 구간들
  if (k.t0 != null) return [[k.t0, k.t1]];
  const p = k.pts, out = []; let a = p[0].t - S.hold;
  for (let i = 1; i < p.length; i++) if (p[i].t - p[i - 1].t > MAXGAP + 0.01 && !p[i].bridge) { out.push([a, p[i - 1].t + S.hold]); a = p[i].t - S.hold; }
  out.push([a, p[p.length - 1].t + S.hold]);
  const [s0, s1] = sceneSpan(k.sc || 0);
  return out.map(([x, y]) => [Math.max(s0, x), Math.min(s1, y)]).filter(([x, y]) => y > x);
}
function blocks(k) {
  const out = [], marks = (k.cuts || []).concat(...(k.offs || [])).sort((p, q) => p - q);   // 끈 구간의 양 끝도 경계다
  for (const [a, b] of segments(k)) {
    let x = a;
    for (const c of marks.filter(m => m < b - 0.004).concat(b)) if (c > x + 0.004) { out.push({ a: x, b: c, on: inRange(k, (x + c) / 2) }); x = c; }
  }
  return out;
}
const startOf = k => segments(k)[0][0], endOf = k => { const s = segments(k); return s[s.length - 1][1]; };
const blockAt = (k, t) => blocks(k).find(q => t >= q.a && t < q.b) || (t >= S.dur - 0.05 ? blocks(k).find(q => q.b >= S.dur - 0.001) : undefined);
/* ---------- 오탐 거르기: 궤적 단위로 다시 확인한다 ---------- */
async function verifyTrack(tr) {   // 후보 주변을 여러 배율로 확대해 다시 검출한다. 진짜 얼굴은 다시 잡히고 옷 무늬 같은 오탐은 사라진다.
  const dp = tr.pts.filter(p => !p.c && !p.p), best = dp.reduce((a, b) => b.s > a.s ? b : a), mid = dp[dp.length >> 1];
  let v = 0;
  for (const p of best === mid ? [best] : [best, mid]) {
    await show(p.t);
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2, sz = Math.max(p.w, p.h);
    for (const mul of [6, 4, 9]) {   // 너무 바짝 자르면 작은 얼굴은 오히려 안 잡혀서 6배부터 본다
      const side = Math.min(S.W, S.H, Math.max(120, mul * sz));
      const r = { x: Math.min(Math.max(0, cx - side / 2), S.W - side), y: Math.min(Math.max(0, cy - side / 2), S.H - side), w: side, h: side };
      for (const d of await detectRegion(r, 0.25)) {
        const off = Math.hypot(d.x + d.w / 2 - cx, d.y + d.h / 2 - cy), ratio = Math.max(d.w, d.h) / sz;
        if (off < 0.6 * sz && ratio > 0.4 && ratio < 2.5) v = Math.max(v, d.s);
      }
      if (v >= 0.6) return v;
    }
  }
  return v;
}
function bodyFrac(tr) {            // 더 확실한 얼굴 바로 아래에 붙어 있는 비율(몸통 오탐의 전형적인 자리)
  let hit = 0;
  const dp = tr.pts.filter(p => !p.c);
  for (const p of dp) {
    for (const o of S.tracks) {
      if (o === tr || !(o.agree > 0 || o.best > tr.best)) continue;
      const b = boxAt(o, p.t); if (!b) continue;
      const cy = p.y + p.h / 2, ob = b.y + b.h;
      if (Math.abs(p.x + p.w / 2 - b.x - b.w / 2) < 1.2 * b.w && cy > ob && cy - ob < 5 * b.h && p.w >= 0.7 * b.w) { hit++; break; }
    }
  }
  return hit / dp.length;
}
async function classifyAll(step) {
  const mode = opt.fpFilter;
  const T = mode === 'strong' ? { sure: 0.92, ver: 0.6, den: 0.5, flick: 0.85 } : { sure: 0.85, ver: 0.45, den: 0.35, flick: 0.75 };
  const todo = S.tracks.slice().sort((a, b) => a.bestT - b.bestT);   // 다시 확인할 때도 영상을 앞에서부터 읽는다. 판정은 서로 영향을 주지 않아 순서와 무관하다
  for (let i = 0; i < todo.length; i++) {
    const tr = todo[i], dp = tr.pts.filter(p => !p.c), n = dp.length, span = dp[n - 1].t - dp[0].t;
    const asp = dp.map(p => p.w / p.h).sort((a, b) => a - b)[n >> 1];
    tr.density = n / (span / step + 1); tr.mean = dp.reduce((a, p) => a + p.s, 0) / n; tr.aspect = asp;
    tr.body = bodyFrac(tr); tr.verify = null; tr.weak = false; tr.reason = '';
    const fp = dp.filter(p => !p.p), bf = tr.bestF || 0;
    tr.pose = n - fp.length;
    const ag = tr.agree || 0, poseOn = poseModel && opt.finder === 'head';
    const seen = Math.min(ag * step, span + step / 2 + 0.05);   // 전환 앞뒤로 촘촘히 본 표본이 시간을 부풀리지 않게 한다
    const poseOK = ag >= 2 && seen >= SURE_TIME && ag / n >= 0.25;   // 자세 모델이 충분한 시간 동안 머리로 확인한 사람은 그대로 믿는다
    if (mode === 'off') continue;
    let reason = ''; tr.short = false;
    if ((tr.sus || 0) * 2 > n && bf < T.sure) reason = '다른 사람의 손이 있는 자리';
    else if (!poseOK && !fp.length) { reason = '너무 잠깐만 잡힘'; tr.short = true; }
    else if (poseOn && ag === 0 && n >= 2 && tr.body >= 0.5) reason = '다른 사람 머리 아래 몸통 자리';   // 옷 무늬·소매를 얼굴로 본 경우
    else if (!poseOK) {
      if (bf < T.sure || S.verifyAll) {
        say(`후보 다시 확인 중 ${i + 1}/${todo.length}`);
        tr.verify = await verifyTrack(tr);
      }
      if (bf < T.sure) {
        if (tr.verify < T.ver) reason = '확대해서 다시 보니 얼굴이 아님';
        else if (poseOn && ag === 0 && n >= 3 && tr.mean < 0.7 && tr.verify < 0.7) reason = '여러 번 봐도 사람 몸이 확인되지 않음';   // 나뭇잎·무늬를 얼굴로 본 경우
        else if (tr.body >= 0.6 && tr.verify < 0.7) reason = '얼굴 바로 아래 몸통 자리';
        else if (tr.density < T.den && bf < T.flick && tr.verify < 0.7) reason = '잠깐씩만 잡힘';
        else if (step < 0.07 && n < 3 && tr.verify < 0.7) reason = '한두 프레임만 잡힘';
      }
      if (!reason && (asp < 0.45 || asp > 1.7)) reason = '얼굴 비율이 아님';
    }
    tr.weak = !!reason; tr.reason = reason; tr.masked = !reason;
  }
  await backfill(step);
  linkFragments();
  absorbShort();
  mergeDoubles();
  if (step < 0.07) for (const tr of S.tracks) smooth(tr, 2);   // 매 프레임 분석은 가림이 떨리지 않게 살짝 고르게 한다
  for (const tr of S.tracks) {   // 자세로만 잡힌 순간은 머리가 작게 어림되므로, 그 사람의 얼굴 검출 크기(중앙값의 80%)를 하한으로 둔다
    const fs = tr.pts.filter(p => !p.c && !p.p).map(p => Math.max(p.w, p.h)).sort((x, y) => x - y);
    if (fs.length < 3) continue;
    const m = fs[fs.length >> 1] * 0.8;
    for (const p of tr.pts) if (Math.max(p.w, p.h) < m) { p.x += p.w / 2 - m / 2; p.y += p.h / 2 - m / 2; p.w = p.h = m; }
  }
  for (const tr of S.tracks) smoothSize(tr, 3);                // 얼굴 상자와 자세 상자의 크기 차이로 가림이 커졌다 작아졌다 하지 않게
}
function smoothSize(tr, r) {
  const p = tr.pts;
  tr.pts = p.map((c, i) => {
    let w = 0, n = 0;
    for (let j = Math.max(0, i - r); j <= Math.min(p.length - 1, i + r); j++) { if (Math.abs(p[j].t - c.t) > 1.5) continue; w += Math.max(p[j].w, p[j].h); n++; }
    const s = w / n;
    return Object.assign({}, c, { x: c.x + c.w / 2 - s / 2, y: c.y + c.h / 2 - s / 2, w: s, h: s });
  });
}
/* ---------- 끊긴 구간 잇기: 한 번 끊겼다 다시 잡힌 같은 사람을 하나로 합친다 ---------- */
function linkFragments() {
  const T = S.tracks.filter(t => !t.weak), pairs = [], SIM_T = S.simT || 0.75; S.dbg = [];
  const lastDet = t => { for (let i = t.pts.length - 1; i >= 0; i--) if (!t.pts[i].c) return t.pts[i]; };
  for (const A of T) for (const B of T) {
    if (A === B || A.sc !== B.sc) continue;
    const a = lastDet(A), b = B.pts.find(p => !p.c) || B.pts[0], g = b.t - a.t; if (g <= 0 || g > 30) continue;   // 따라가기로 늘어난 꼬리는 빼고, 마지막으로 확실히 잡힌 때부터 잰다
    const sz = (Math.max(a.w, a.h) + Math.max(b.w, b.h)) / 2, d = Math.hypot(a.x + a.w / 2 - b.x - b.w / 2, a.y + a.h / 2 - b.y - b.h / 2) / sz;
    const r = Math.max(a.w, b.w) / Math.min(a.w, b.w), sim = A.sigM && B.sigM ? simSig(A.sigM, B.sigM) : 0;
    const near = g <= 8 && d < 2 && sim >= 0.35;        // 금방, 거의 같은 자리에서 다시 잡힘
    const same = sim >= SIM_T && d <= 2 + 6 * g;        // 자리는 옮겼어도 옷·머리 색이 같고, 그 시간에 갈 수 있는 거리
    S.dbg.push([A.id, B.id, +g.toFixed(1), +d.toFixed(1), +sim.toFixed(2), +r.toFixed(1)]);
    if (r < 2.2 && (near || same)) pairs.push({ A, B, sc: sim - 0.03 * d - 0.01 * g, bridge: g <= 3 && d < 1 });   // 잠깐, 제자리에서 끊긴 경우만 그 사이도 계속 가린다(멀리 잇면 빈 곳에 가림이 떠다닌다)
  }
  pairs.sort((x, y) => y.sc - x.sc);
  const next = new Map(), prev = new Set();
  for (const p of pairs) { if (next.has(p.A) || prev.has(p.B)) continue; next.set(p.A, p); prev.add(p.B); }
  for (const A of T) {
    if (prev.has(A)) continue;
    let cur = A;
    while (next.has(cur)) {
      const { B, bridge } = next.get(cur), t0 = B.pts[0].t, nA = A.nDet, nB = B.nDet;
      B.pts[0].bridge = bridge;                         // 가까운 끊김은 그 사이도 계속 가린다
      A.pts = A.pts.filter(p => p.t < t0).concat(B.pts); A.parts += B.parts; A.nDet = nA + nB;
      if (A.sigM && B.sigM) A.sigM = mixSig(A.sigM, B.sigM, nB / (nA + nB));
      A.pose = (A.pose || 0) + (B.pose || 0);
      if (B.best > A.best) { A.best = B.best; A.bestT = B.bestT; A.thumb = B.thumb; }
      S.tracks.splice(S.tracks.indexOf(B), 1);
      cur = B;
    }
  }
}
function mergeDoubles() {
  const real = k => k.pts.filter(p => !p.c), at = (k, t) => { const p = k.pts; return t >= p[0].t && t <= p[p.length - 1].t ? boxAt(k, t) : null; };
  // (가) 따라가기로 어림한 점이 실제로 검출된 다른 사람 머리 위에 얹혀 있으면 지운다
  for (const A of S.tracks) {
    if (A.weak) continue;
    const keep = A.pts.filter(p => !p.c || !S.tracks.some(B => B !== A && !B.weak && B.pts.some(q => !q.c && Math.abs(q.t - p.t) < 0.011 && apart(q, p) < NEAR)));
    if (keep.length && keep.length < A.pts.length) A.pts = keep;
  }
  // (나) 한 기록이 끝날 즈음 같은 자리에서 다른 기록이 시작되고 옷 색도 같으면 같은 사람이다
  for (let again = true; again;) {
    again = false;
    outer: for (const A of S.tracks) for (const B of S.tracks) {
      if (A === B || A.weak || B.weak || A.sc !== B.sc) continue;
      const ra = real(A), rb = real(B); if (!ra.length || !rb.length) continue;
      const a1 = ra[ra.length - 1].t, b0 = rb[0].t, lap = a1 - b0;
      if (ra[0].t >= b0 || rb[rb.length - 1].t <= a1 || lap < -0.001 || lap > 0.6) continue;
      if (!(A.sigM && B.sigM) || simSig(A.sigM, B.sigM) < 0.6) continue;
      const ts = B.pts.filter(p => p.t >= b0 && p.t <= a1).map(p => [p, at(A, p.t)]).filter(q => q[1]);
      if (!ts.length || ts.some(([p, q]) => apart(p, q) > 1)) continue;
      // 겹치는 동안은 두 자리를 모두 덮는 크기로 남긴다
      const head = B.pts.map(p => { const q = ts.find(x => x[0] === p); if (!q) return p; const s = b => { const m = Math.max(b.w, b.h), [x, y] = mid(b); return { x: x - m / 2, y: y - m / 2, w: m, h: m }; }; return Object.assign({}, p, enclose(s(p), s(q[1]))); }).filter(p => p.t >= b0);
      A.pts = A.pts.filter(p => p.t < b0).concat(head); A.parts += B.parts; A.pose = (A.pose || 0) + (B.pose || 0);
      A.sigM = mixSig(A.sigM, B.sigM, B.nDet / (A.nDet + B.nDet)); A.nDet += B.nDet;
      if (B.best > A.best) { A.best = B.best; A.bestT = B.bestT; A.thumb = B.thumb; }
      S.tracks.splice(S.tracks.indexOf(B), 1); again = true; break outer;
    }
  }
}
async function classifyPhoto(dets) {   // 사진은 여러 번 본 기록이 없으므로 점수, 자세 확인, 확대해서 다시 본 결과로만 가른다. 애매하면 가리는 쪽이다
  const mode = opt.fpFilter, strong = mode === 'strong', sure = strong ? 0.92 : 0.8, ver = strong ? 0.6 : 0.4;
  S.tracks = dets.sort((a, b) => a.x - b.x).map(d => { const k = { id: S.nextId++, pts: [], masked: true, best: 0, bestT: 0, thumb: null, parts: 1, nDet: 0, sc: 0, weak: false, reason: '' }; addPoint(k, 0, d); return k; });
  for (let i = 0; i < dets.length && !S.cancel; i++) {
    const tr = S.tracks[i], d = dets[i], bf = tr.bestF || 0, asp = d.w / d.h; let reason = '';
    Object.assign(tr, { pose: d.p ? 1 : 0, mean: d.s, aspect: asp, density: 1, verify: null, body: bodyFrac(tr) });
    if (mode === 'off') continue;
    if (tr.sus && bf < sure) reason = '다른 사람의 손이 있는 자리';
    else if (d.p) { if (d.s < 0.5 && d.ps < (strong ? 0.45 : 0.3) && (d.hits || 1) < 3) reason = '머리인지 확실하지 않음'; }   // 자세로만 어림한 자리. 손이나 옷 무늬일 때가 많다
    else if (!tr.agree && bf < sure) {
      say(`후보 다시 확인 중 ${i + 1}/${dets.length}`); tr.verify = await verifyTrack(tr);
      if (tr.verify < ver) reason = '확대해서 다시 보니 얼굴이 아님';
      else if (tr.body && tr.verify < 0.7) reason = '얼굴 바로 아래 몸통 자리';
    }
    if (!reason && !d.p && !tr.agree && (asp < 0.45 || asp > 1.7)) reason = '얼굴 비율이 아님';
    tr.weak = !!reason; tr.reason = reason; tr.masked = !reason;
  }
}
async function backfill(step) {   // 처음 잡힌 때(또는 끊겼다 다시 잡힌 때)부터 시간을 거슬러 머리 무늬를 따라가, 늦게 시작하는 가림과 빈 구간을 채운다
  const limit = +opt.follow, dt = Math.max(step, 0.066), cen = b => [b.x + b.w / 2, b.y + b.h / 2]; if (!limit) return;
  const jobs = [], want = new Set();
  for (const k of S.tracks.filter(k => !k.weak && k.nDet * step >= SURE_TIME)) {
    const s0 = k.sc ? S.scenes[k.sc - 1] + 0.5 / (S.fps || 30) : 0;   // 이 장면의 첫 프레임
    k.pts.forEach((b0, i, P) => {
      const prev = i ? P[i - 1] : null; if (b0.c || b0.t < s0 + 0.02 || (prev && b0.t - prev.t < 1.6 * step + 0.02)) return;
      const ts = []; for (let t = b0.t - dt; t > (prev ? prev.t + 0.01 : s0 - dt) && b0.t - t <= limit + 0.001; t -= dt) { ts.push(Math.max(s0, t)); if (t <= s0) break; }
      if (ts.length) { jobs.push({ k, b0, ts, got: [] }); ts.concat(b0.t).forEach(t => want.add(t)); }
    });
  }
  // (가) 무늬 따라가기: 영상을 앞에서부터 한 번만 읽도록 시간순으로 한다
  const times = [...want].sort((a, b) => a - b), order = jobs.slice().sort((a, b) => a.b0.t - b.b0.t); let read = 0;
  for (let n = 0; n < order.length; n++) {
    const { k, b0, ts, got } = order[n]; say(`빈 구간 채우는 중 ${n + 1}/${order.length}`);
    while (read < times.length && times[read] <= b0.t) await frameAt(times[read++]);
    await frameAt(b0.t); const tpl = makeTpl(b0); let l = b0;
    for (const tt of ts) {
      await frameAt(tt); const b = coast(l, tpl); if (!b) break;
      const [x, y] = cen(b); if (x < 0 || y < 0 || x > S.W || y > S.H) break;
      if (k.sigM && simSig(k.sigM, grabSig(b)) < 0.45) break;
      got.push(l = { t: tt, x: b.x, y: b.y, w: b.w, h: b.h, s: b.s, c: 1, back: 1 });
    }
  }
  // (나) 다른 사람 자리에 얹힌 데부터는 버리고, 나머지를 그 사람 기록에 넣는다
  for (const k of new Set(jobs.map(j => j.k))) {
    const add = [];
    for (const j of jobs) if (j.k === k) for (const b of j.got) {
      const [x, y] = cen(b);
      if (S.tracks.some(o => { if (o === k || o.weak) return false; const q = boxAt(o, b.t); if (!q) return false;
        const [qx] = cen(q); return iou(q, b) > 0.4 || (Math.abs(x - qx) < 1.2 * q.w && y > q.y + q.h && y - q.y - q.h < 5 * q.h && b.w >= 0.7 * q.w); })) break;
      add.push(b);
    }
    if (add.length) k.pts = k.pts.concat(add).sort((a, b) => a.t - b.t);
  }
}
function absorbShort() {   // 잠깐 잡힌 조각이라도 확인된 사람이 비운 자리·시간에 딱 들어맞으면 그 사람 것으로 돌려준다
  const gap = (a, b) => Math.hypot(a.x + a.w / 2 - b.x - b.w / 2, a.y + a.h / 2 - b.y - b.h / 2) / Math.max(a.w, a.h, b.w, b.h);
  for (const W of S.tracks.filter(t => t.weak && (t.sus || 0) * 2 <= t.nDet && t.pts[t.pts.length - 1].t - t.pts[0].t < 1)) {
    const w0 = W.pts[0], w1 = W.pts[W.pts.length - 1]; let best = null, bd = 1.5;
    for (const K of S.tracks) {
      if (K.weak || K.sc !== W.sc || K.pts.some(p => p.t >= w0.t && p.t <= w1.t) || (K.sigM && W.sigM && simSig(K.sigM, W.sigM) < 0.5)) continue;
      const a = K.pts.filter(p => p.t < w0.t).pop(), b = K.pts.find(p => p.t > w1.t);
      const da = a && w0.t - a.t <= 2 ? gap(a, w0) : 9, db = b && b.t - w1.t <= 2 ? gap(b, w1) : 9;
      const d = W.short ? Math.min(da, db) : Math.max(da, db);   // 얼굴이 아니라고 판정된 후보는 앞뒤 자리가 모두 맞을 때만
      if (d < bd) { bd = d; best = K; }
    }
    if (!best) continue;
    best.pts = best.pts.concat(W.pts).sort((x, y) => x.t - y.t);
    S.tracks.splice(S.tracks.indexOf(W), 1);
  }
}
function smooth(tr, r) {
  const p = tr.pts;
  tr.pts = p.map((c, i) => {
    let x = 0, y = 0, w = 0, h = 0, n = 0;
    for (let j = Math.max(0, i - r); j <= Math.min(p.length - 1, i + r); j++) {
      if (Math.abs(p[j].t - c.t) > 0.15) continue;
      x += p[j].x + p[j].w / 2; y += p[j].y + p[j].h / 2; w += p[j].w; h += p[j].h; n++;
    }
    return Object.assign({}, c, { x: x / n - w / n / 2, y: y / n - h / n / 2, w: w / n, h: h / n });
  });
}
const SAFE_SCALE = 1.1;   // 가림 크기가 이보다 작으면 얼굴 상자를 다 덮지 못한다. 가림을 머리 쪽으로 조금 올려 그리므로 턱부터 드러난다. 화면 쪽에서 알린다
function maskRect(b) {
  const head = opt.area === 'head', f = Math.max(b.w, b.h), s = f * +opt.maskScale * (head ? 1.12 : 1);
  return { x: b.x + b.w / 2 - s / 2, y: b.y + b.h / 2 - s / 2 - (head ? 0.1 * f : 0), w: s, h: s };
}

/* ---------- 가려 그리기 ---------- */
let pic = video;   // 그릴 때 쓰는 원본 화면. 저장할 때만 디코더가 푼 프레임으로 바꾼다
const BLUR = { 1: 0.12, 2: 0.18, 3: 0.25, 4: 0.36, 5: 0.5 };   // 가림 크기에 대한 흐림 반경. 크기에 비례하므로 멀리 있는 얼굴도 같은 정도로 흐려진다
const layer = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; return [c, g]; };
const [cellC, cellG] = layer(48, 48), [avgC, avgG] = layer(4, 4);
const pool = {};   // 임시 화면은 크기별로 따로 둔다. 작은 가림에 큰 화면을 쓰면 복사 비용 때문에 느려진다
function scratch(n) { let z = 48; while (z < n) z *= 2; return pool[z] || (pool[z] = layer(z, z)); }

/* 가림 모양. 크기 1짜리 틀에서 h는 가로·세로 반지름, r은 모서리 둥글기 */
const SHAPES = { rect: { h: [0.5, 0.5], r: 0 }, round: { h: [0.5, 0.5], r: 0.2 }, circle: { h: [0.52, 0.52] }, oval: { h: [0.46, 0.56] } };
const tiles = {};
function shapeTile(name, feather, manual) {   // 모양과 페더를 담은 투명도 틀. 원래 가림 안쪽은 100%이고, 그 바깥으로만 옅어진다
  const key = [name, feather, manual].join(); if (tiles[key]) return tiles[key];
  const S0 = SHAPES[name], h = manual && !('r' in S0) ? [0.5, 0.5] : S0.h, O = [h[0] + feather, h[1] + feather], N = 256;
  const [c, g] = layer(N, N), sx = N / (2 * O[0]), sy = N / (2 * O[1]);
  const fill = grow => {
    const a = (h[0] + grow) * sx, b = (h[1] + grow) * sy; g.beginPath();
    if ('r' in S0) { const q = S0.r + grow; if (q && g.roundRect) g.roundRect(N / 2 - a, N / 2 - b, 2 * a, 2 * b, Math.min(a, b, q * Math.min(sx, sy))); else g.rect(N / 2 - a, N / 2 - b, 2 * a, 2 * b); }
    else g.ellipse(N / 2, N / 2, a, b, 0, 0, 7);
    g.fill();
  };
  if (feather) { const K = 32; g.globalCompositeOperation = 'lighter'; g.fillStyle = `rgba(0,0,0,${1 / K})`; for (let i = 0; i < K; i++) { const u = (i + 0.5) / K; fill(feather * (u < 0.5 ? Math.sqrt(u / 2) : 1 - Math.sqrt((1 - u) / 2))); } g.globalCompositeOperation = 'source-over'; }
  g.fillStyle = '#000'; fill(0);
  if (Object.keys(tiles).length > 60) for (const k of Object.keys(tiles)) delete tiles[k];
  return (tiles[key] = { c, O });
}
function visible(r) { const x = Math.max(0, r.x), y = Math.max(0, r.y), w = Math.min(S.W, r.x + r.w) - x, h = Math.min(S.H, r.y + r.h) - y; return w >= 1 && h >= 1 ? { x, y, w, h } : null; }
function spill(g, W, H, r) {   // 화면 밖으로 나간 영역도 자리에 맞춰 그린다
  const v = visible(r); if (v) g.drawImage(pic, v.x, v.y, v.w, v.h, (v.x - r.x) / r.w * W, (v.y - r.y) / r.h * H, v.w / r.w * W, v.h / r.h * H);
}
function paintCover(ctx, r, style, k, kind) {   // 블러·모자이크·단색을 모양과 페더에 맞춰 그린다
  if (!visible(r)) return;
  let name = opt.shape; if (kind === 'merged' && name === 'oval') name = 'circle';   // 둘을 합친 가림은 폭이 좁은 타원으로 그리지 않는다
  const { c: tile, O } = shapeTile(name, +opt.feather / 100 * 0.4, kind === 'manual');
  const R = { x: r.x + r.w / 2 - r.w * O[0], y: r.y + r.h / 2 - r.h * O[1], w: 2 * r.w * O[0], h: 2 * r.h * O[1] }, v = visible(R);
  const full = Math.max(R.w, R.h) * k, q = Math.min(1, (style === 'mosaic' ? 1400 : 144) / full) * k;   // 블러는 작게 그려 늘려도 같아 보인다
  const LW = Math.max(2, Math.ceil(R.w * q)), LH = Math.max(2, Math.ceil(R.h * q));
  const [lay, layG] = scratch(Math.max(LW, LH));
  layG.globalCompositeOperation = 'source-over'; layG.filter = 'none'; layG.clearRect(0, 0, lay.width, lay.height);
  if (style === 'solid') { layG.fillStyle = '#1b2420'; layG.fillRect(0, 0, LW, LH); }
  else {
    avgG.clearRect(0, 0, 4, 4); avgG.drawImage(pic, v.x, v.y, v.w, v.h, 0, 0, 4, 4);   // 맨 아래에 평균색을 깔아, 화면 가장자리에서도 원본이 비치지 않게 한다
    layG.imageSmoothingEnabled = true; layG.drawImage(avgC, 0, 0, LW, LH);
    if (style === 'blur' && HAS_FILTER) {
      const rad = Math.max(6, Math.max(r.w, r.h) * BLUR[opt.blurPower]), m = 2 * rad, B = { x: R.x - m, y: R.y - m, w: R.w + 2 * m, h: R.h + 2 * m };
      layG.save(); layG.filter = `blur(${(rad * q).toFixed(1)}px)`; layG.translate(-m * q, -m * q); spill(layG, B.w * q, B.h * q, B); layG.restore();
    } else {
      const cell = style === 'blur' ? Math.max(6, Math.max(r.w, r.h) * BLUR[opt.blurPower]) * 1.4 : Math.max(r.w, r.h) / +opt.cells;
      const nx = Math.min(48, Math.ceil(R.w / cell)), ny = Math.min(48, Math.ceil(R.h / cell)), G = { x: R.x, y: R.y, w: nx * cell, h: ny * cell };
      cellG.clearRect(0, 0, 48, 48); cellG.drawImage(avgC, 0, 0, nx, ny); spill(cellG, nx, ny, G);
      layG.imageSmoothingEnabled = style === 'blur'; layG.drawImage(cellC, 0, 0, nx, ny, 0, 0, G.w * q, G.h * q); layG.imageSmoothingEnabled = true;
    }
  }
  layG.globalCompositeOperation = 'destination-in'; layG.drawImage(tile, 0, 0, LW, LH);
  const was = ctx.imageSmoothingQuality; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(lay, 0, 0, LW, LH, R.x, R.y, R.w, R.h); ctx.imageSmoothingQuality = was;
}
function paintMask(ctx, r, style, emoji, k, kind, part) {   // part: 'cover'면 아래에 까는 것만, 'emoji'면 이모지만, 비면 둘 다
  // 이모지는 모자이크 위에 얹어 빈틈으로 얼굴이 비치지 않게 한다(끌 수 있음)
  if (style !== 'emoji') paintCover(ctx, r, style, k, kind);
  else {
    if (part !== 'emoji' && (opt.emojiMosaic === 'on' || kind === 'manual')) paintCover(ctx, r, 'mosaic', k, kind);   // 직접 그린 네모는 이모지만으로 다 덮이지 않는다
    if (part === 'cover') return;
    const s = Math.max(r.w, r.h);
    ctx.font = `${s * 0.9}px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(emoji, r.x + r.w / 2, r.y + r.h / 2 + s * 0.05);
  }
}
const mid = b => [b.x + b.w / 2, b.y + b.h / 2];
const NEAR = 0.7;   // 머리 크기의 0.7배 안쪽이면 거의 같은 자리로 본다
function apart(a, b) { const [x, y] = mid(a), [u, v] = mid(b); return Math.hypot(x - u, y - v) / ((Math.max(a.w, a.h) + Math.max(b.w, b.h)) / 2); }
function enclose(a, b) {   // 두 정사각형 가림(둥근 이모지)을 모두 덮는 가장 작은 하나
  const [x, y] = mid(a), [u, v] = mid(b), ra = a.w / 2, rb = b.w / 2, d = Math.hypot(u - x, v - y);
  if (d + rb <= ra) return a; if (d + ra <= rb) return b;
  const R = (d + ra + rb) / 2, k = d ? (R - ra) / d : 0;
  return { x: x + (u - x) * k - R, y: y + (v - y) * k - R, w: 2 * R, h: 2 * R };
}
function masksAt(t) {   // 이 순간에 그릴 가림들. 거의 같은 자리의 것은 둘을 다 덮는 하나로 합친다(가려지는 범위는 줄지 않는다)
  const L = [];
  for (const tr of S.tracks) { if (!tr.masked || !inRange(tr, t)) continue; const b = boxAt(tr, t); if (b) L.push({ tr, b, r: maskRect(b), g: -1 }); }
  L.sort((a, b) => !!b.tr.emoji - !!a.tr.emoji || b.tr.pts.length - a.tr.pts.length);   // 직접 지정한 이모지를 먼저, 그다음 오래 나온 사람의 이모지를 쓴다
  const out = [];
  for (const m of L) {
    const hit = out.find(o => o.all.some(q => apart(q.b, m.b) < NEAR));
    if (hit) { hit.all.push(m); hit.r = enclose(hit.r, m.r); } else out.push({ tr: m.tr, r: m.r, all: [m] });
  }
  return out;
}
const emojiFor = tr => { if (tr.emoji) return tr.emoji; const v = opt.emojiPick; return v === 'mix' ? EMOJI[tr.id % EMOJI.length] : v; };
function paintFrame(ctx, cw, t, editing, only) {   // editing: 편집 표시를 함께 그린다. 숫자면 글씨와 선을 그 배수로(작은 화면용). only: 점검할 때 설정 대신 쓸 방식
  const k = cw / S.W; LINE = editing > 1 ? +editing : 1;
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.drawImage(pic, 0, 0, S.W, S.H);
  const style = only || opt.maskStyle;
  // 단체 사진은 사람이 붙어 있어, 옆 사람의 모자이크가 이모지를 덮지 않게 모자이크를 모두 깐 다음 이모지를 얹는다
  for (const part of S.photo && style === 'emoji' ? ['cover', 'emoji'] : ['']) for (const m of masksAt(t)) paintMask(ctx, m.r, style, emojiFor(m.tr), k, m.all.length > 1 ? 'merged' : '', part);
  if (editing) for (const tr of S.tracks) {
    const b = boxAt(tr, t); if (!b) continue;
    const r = maskRect(b), on = inRange(tr, t), sel = S.sel === tr;
    if (!(tr.masked && on)) {
      if (tr.weak && !tr.masked) outline(ctx, r, k, sel ? '#ffffff' : 'rgba(255,255,255,.55)', sel ? '선택 · 후보' : '후보');
      else outline(ctx, r, k, sel ? '#ffffff' : '#f0a064', (sel ? '선택 · ' : '') + (tr.masked ? '이 구간 꺼짐' : '공개'));
    } else if (sel) outline(ctx, r, k, '#ffffff', '선택', true);
  }
  for (const m of S.manual) {
    if (t < m.t0 || t > m.t1) continue;
    const on = inRange(m, t), sel = S.sel === m;
    if (on) paintMask(ctx, m, style === 'emoji' && !m.emoji ? 'mosaic' : style, m.emoji, k, 'manual');
    if (editing) outline(ctx, m, k, sel ? '#ffffff' : on ? '#62c79c' : '#f0a064', (sel ? '선택 · ' : '') + (on ? '직접 가림' : '이 구간 꺼짐'), sel && on);
  }
  if (editing && S.drag) outline(ctx, S.drag, k, '#ffffff', '');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}
let LINE = 1;
function outline(ctx, r, k0, color, label, solid) {
  const k = k0 / LINE;
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = 2 / k; ctx.setLineDash(solid ? [] : [8 / k, 6 / k]);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  if (label) { ctx.setLineDash([]); ctx.font = `600 ${13 / k}px sans-serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillStyle = color; ctx.fillText(label, r.x, r.y - 3 / k); }
  ctx.restore();
}

/* ---------- 분석 실행 ----------
   h.start()  상태를 비운 직후   h.frame(t, 끝난 수, 전체 수, 그릴지)  표본 하나를 볼 때마다. 그릴지가 참일 때만 화면을 다시 그린다   h.status(글)  안내가 바뀔 때 */
async function analyze(h = {}) {
  say = h.status || (() => {}); S.busy = 'analyze'; S.cancel = false;
  try { await modelReady; } catch (e) { S.busy = null; S.scan = 'error'; throw e; }
  video.pause(); S.tracks = []; S.nextId = 1; S.sel = null; S.undo = []; S.scenes = []; S.result = null;
  S.scan = 'part'; S.seen = 0; S.noPose = !poseModel && opt.finder === 'head';
  if (h.start) h.start();
  if (S.photo) return analyzePhoto(h);
  const iv = opt.interval, mode = opt.precision, conf = SENS[opt.sens];
  const perFrame = iv === 'frame', step = S.step = perFrame ? 1 / (S.fps || 30) : +iv;
  S.hold = Math.min(0.3, Math.max(0.1, step * 1.2));   // 앞뒤 유지 시간: 분석 간격만큼만. 길면 시작 부분에서 가림이 멈춰 보인다
  const N = Math.max(1, perFrame ? Math.floor(S.dur / step) : Math.floor(S.dur / step) + 1);
  const t0 = performance.now(), f = 1 / (S.fps || 30); clock.read = clock.find = 0; past.clear();
  const alt = opt.light === 'on' && poseModel && opt.finder === 'head' && !perFrame;   // 한 번 걸러 한 번은 가볍게 본다
  const look = async (t, light) => { await show(t); grabFrame(); assign(t, await detectFrame(mode, conf, light)); };
  let pt = null, pth = null, drawn = -1e9;
  try {
    await openReader(); const how = reader ? 'frames' : 'seek';
    for (let i = 0; i < N && !S.cancel; i++) {
      const t = Math.min(perFrame ? (i + 0.5) * step : i * step, S.dur - 0.001);
      const th = await thumbAt(t);
      if (pth) for (const c of await findCuts(pt, pth, t, th, [])) {   // 전환이 있으면 옛 장면의 마지막 프레임과 새 장면의 첫 프레임을 더 본다
        if (c - 0.5 * f > pt + 0.6 * f) await look(c - 0.5 * f);
        S.scenes.push(c);
        if (c + 0.5 * f < t - 0.6 * f) await look(c + 0.5 * f);
        pt = c;
      }
      pt = t; pth = th;
      await look(t, alt && i % 2 === 1); S.seen = i + 1 < N ? t : S.dur;
      const draw = performance.now() - drawn > 1000;   // 가림을 그리는 일은 폰에서 느리다. 찾기에는 필요 없으니 1초에 한 번만 보여 준다
      if (draw && reader) reader.preview(); if (h.frame) h.frame(t, i + 1, N, draw); if (draw) drawn = performance.now();
      const el = (performance.now() - t0) / 1000, left = el / (i + 1) * (N - i - 1);
      say(`${Math.round((i + 1) / N * 100)}% · 남은 시간 약 ${fmt(left)}`);
    }
    const t1 = performance.now(); await classifyAll(step); if (S.seen === S.dur) S.scan = 'done';
    S.time = { how, all: (performance.now() - t0) / 1000, read: clock.read / 1000, find: clock.find / 1000, check: (performance.now() - t1) / 1000, looks: N };
    return { stopped: S.scan !== 'done', kept: S.tracks.filter(t => !t.weak).length, weak: S.tracks.filter(t => t.weak).length, seconds: (performance.now() - t0) / 1000 };
  } catch (e) { S.scan = 'error'; throw e; } finally { F = null; past.clear(); await closeReader(); S.busy = null; }
}

async function analyzePhoto(h) {   // 한 장을 잘게 나눠 한 번 본다. 중간에 멈추면 찾던 것을 버리고, 저장 전에 경고가 나온다
  S.time = null; S.hold = 1; eyeT = 0; F = null; const t0 = performance.now(), mode = opt.precision, R = regions(mode); let n = 0;
  const N = R.length + (poseModel && opt.finder === 'head' ? poseTiles(R).length : 0);
  try {
    tell = k => { n += k; say(`${Math.round(n / N * 100)}%`); if (h.frame) h.frame(0, n, N); };
    const dets = await detectFrame(mode, SENS[opt.sens]);
    if (!S.cancel) await classifyPhoto(dets);
    if (S.cancel) S.tracks = []; else { S.scan = 'done'; S.seen = S.dur; }
    return { stopped: S.cancel, kept: S.tracks.filter(t => !t.weak).length, weak: S.tracks.filter(t => t.weak).length, seconds: (performance.now() - t0) / 1000 };
  } catch (e) { S.tracks = []; S.scan = 'error'; throw e; } finally { tell = null; S.busy = null; }
}

/* ---------- 이대로 저장하면 얼굴이 드러날 수 있는 까닭 ----------
   누락은 눈에 띄지 않으므로, 화면 쪽은 저장하기 전에 saveDoubts가 비어 있는지 보고 아니면 꼭 물어본다 */
function scanDoubts() {
  const L = [], rest = S.seen ? ` ${fmt1(S.seen)}까지만 찾았습니다. 그 뒤에는 얼굴이 그대로 나올 수 있습니다.` : ' 찾은 얼굴이 없습니다. 얼굴이 그대로 나올 수 있습니다.';
  if (S.scan === 'none') L.push('아직 얼굴 찾기를 하지 않았습니다.');
  if (S.scan === 'part') L.push('얼굴 찾기를 중간에 멈춰서' + rest);
  if (S.scan === 'error') L.push('얼굴을 찾는 중 문제가 생겨서' + (S.seen === S.dur ? ' 마지막 확인을 끝내지 못했습니다. 빠진 얼굴이 있을 수 있습니다.' : rest));
  if (S.noPose) L.push('필요한 파일 하나를 불러오지 못해 얼굴이 잘 보이는 사람만 찾았습니다. 등을 돌린 사람은 빠졌을 수 있으니, 새로고침한 뒤 다시 찾아 주세요.');
  return L;
}
function saveDoubts() {
  const L = scanDoubts();
  if (!S.tracks.concat(S.manual).some(k => (k.t0 != null || k.masked) && blocks(k).some(q => q.on))) L.push('가려진 곳이 하나도 없습니다. 모든 얼굴이 원본 그대로 나옵니다.');
  return L;
}

function findOverlaps() {   // 가림 둘이 머리 하나 거리 안에 든 구간. 누군가 가려지거나 옮겨붙기 쉬운 곳이라 따로 검수하게 한다
  if (S.photo) return [];   // 사진은 한눈에 다 보인다
  const out = [], dt = Math.max(0.05, S.dur / 6000); let cur = null;
  const L = S.tracks.filter(k => k.masked);
  if (L.length > 1) for (let t = 0; t <= S.dur; t += dt) {
    const B = []; for (const k of L) if (inRange(k, t)) { const b = boxAt(k, t); if (b) B.push(b); }
    let hit = false;
    for (let i = 0; i < B.length && !hit; i++) for (let j = i + 1; j < B.length; j++) if (apart(B[i], B[j]) < 1) { hit = true; break; }
    if (hit) { if (cur && t - cur[1] <= 0.35) cur[1] = t; else out.push(cur = [t, t]); }
  }
  return out.filter(([a, b]) => b - a >= 0.09);
}

/* ---------- 편집: 구간 나누기, 켜고 끄기, 되돌리기 ---------- */
if (video.requestVideoFrameCallback) (function watch() { video.requestVideoFrameCallback((n, m) => { S.frameT = m.mediaTime; watch(); }); })();
function frameStart() {   // 지금 화면에 보이는 프레임의 시작 시각. 이 값으로 정해야 저장한 영상에서도 같은 프레임부터 가려진다
  const t = video.currentTime, f = 1 / (S.fps || 30);
  return S.frameT != null && t - S.frameT >= -0.005 && t - S.frameT < 1.6 * f ? S.frameT : Math.max(0, t - f);
}
function remember() {
  S.undo.push({ tracks: S.tracks.map(t => [t, Object.assign({}, t)]), manual: S.manual.map(m => [m, Object.assign({}, m)]), sel: S.sel });
  if (S.undo.length > 50) S.undo.shift();
}
function undo() {
  const u = S.undo.pop(); if (!u || S.busy) return false;
  const back = ([o, c]) => { for (const k of Object.keys(o)) if (!(k in c)) delete o[k]; return Object.assign(o, c); };
  S.tracks = u.tracks.map(back); S.manual = u.manual.map(back); S.sel = u.sel; return true;
}
function setBlock(x, a, b, on) {   // [a, b) 구간을 켜거나 끈다. 이미 꺼진 구간과 겹치는 부분은 정리한다
  const rest = []; for (const [p, q] of x.offs || []) { if (q <= a || p >= b) { rest.push([p, q]); continue; } if (p < a) rest.push([p, a]); if (q > b) rest.push([b, q]); }
  if (!on) rest.push([a, b]);
  x.offs = rest.sort((m, n) => m[0] - n[0]);
}
function flip(x, q) {   // 블록 하나를 뒤집는다. 전체가 꺼진 사람이면 그 블록만 켠다
  if (x.t0 == null && !x.masked) { const all = blocks(x); x.masked = true; x.offs = []; for (const o of all) setBlock(x, o.a, o.b, o.a === q.a); }
  else setBlock(x, q.a, q.b, !q.on);
}
const addCut = (x, t) => { if (!(x.cuts || []).some(c => Math.abs(c - t) < 0.004)) x.cuts = (x.cuts || []).concat(t).sort((a, b) => a - b); };
function firstEmoji(text) {   // 입력한 글자에서 이모지 하나만 꺼낸다
  const list = window.Intl && Intl.Segmenter ? [...new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(text)].map(x => x.segment) : [...text];
  return list.find(c => /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(c)) || '';
}
function hitsAt(p, t) {   // 이 자리에 있는 가림들. 작은 것부터
  const hits = [], inside = r => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  for (const m of S.manual) if (t >= m.t0 && t <= m.t1 && inside(m)) hits.push([m.w * m.h, m]);
  for (const tr of S.tracks) { const b = boxAt(tr, t); if (!b) continue; const r = maskRect(b); if (inside(r)) hits.push([r.w * r.h, tr]); }
  return hits.sort((a, b) => a[0] - b[0]).map(h => h[1]);
}

/* ---------- 새 영상으로 만들기 ----------
   먼저 WebCodecs로 한 프레임씩 만든다(빠진 프레임 없음, 소리는 원본 그대로 복사).
   이 브라우저나 영상에서 안 되면 재생하면서 녹화하는 방식으로 넘어간다.
   h.start()   h.frame(t, 그려진 캔버스)   h.status(글) */
function outSize() {
  const res = opt.outRes, k = res === 'src' ? 1 : Math.min(1, +res / Math.min(S.W, S.H));
  return [Math.round(S.W * k / 2) * 2, Math.round(S.H * k / 2) * 2];
}
async function exportPhoto(h) {   // 원본 크기로 가려서 새 파일로 만든다. 캔버스에서 만들므로 촬영 위치 같은 원본 정보와 함께 든 영상(모션 포토)은 따라가지 않는다
  say = h.status || (() => {}); S.busy = 'export'; S.cancel = false; if (h.start) h.start(); const t0 = performance.now();
  try {
    say('만드는 중'); await new Promise(r => setTimeout(r, 30));   // 큰 사진은 그리는 동안 화면이 멈추니 안내를 먼저 보여 준다
    const png = /png$/i.test(S.file.type || S.file.name), [c, g] = sheet(S.W, S.H);
    paintFrame(g, S.W, 0, false); whole(g);
    const blob = await new Promise(r => c.toBlob(r, png ? 'image/png' : 'image/jpeg', 0.93)); c.width = c.height = 0;
    if (!blob || !blob.size) throw new Error('empty');
    if (S.result) URL.revokeObjectURL(S.result.url);
    return (S.result = { blob, ext: png ? 'png' : 'jpg', url: URL.createObjectURL(blob), how: 'photo', seconds: (performance.now() - t0) / 1000 });
  } finally { S.busy = null; }
}
async function exportVideo(h = {}) {
  if (S.photo) return exportPhoto(h);
  say = h.status || (() => {});
  const keep = opt.audioMode === 'keep'; let au = null, out = null; const t0 = performance.now();
  video.pause(); S.busy = 'export'; S.cancel = false; if (h.start) h.start();
  try {
    if (window.Mediabunny && window.VideoEncoder && window.VideoDecoder && !S.noFast) {
      try { out = await exportFrames(h, keep); } catch (e) { if (!S.cancel) console.warn('프레임 단위 저장을 쓸 수 없어 녹화로 바꿉니다:', e); }
    }
    if (!out && !S.cancel) {
      if (!window.MediaRecorder) throw Object.assign(new Error('no recorder'), { unsupported: true });
      if (keep) { try { au = audioGraph(); } catch (e) { console.warn(e); } }
      out = await exportRecord(h, au);
    }
    if (S.cancel) return null;
    if (!out || !out.blob.size) throw new Error('empty');
    out.ext = out.blob.type.includes('mp4') ? 'mp4' : 'webm'; out.url = URL.createObjectURL(out.blob); out.seconds = (performance.now() - t0) / 1000;
    if (S.result) URL.revokeObjectURL(S.result.url);
    return (S.result = out);
  } finally { pic = video; if (au) au.mon.gain.value = 1; video.muted = false; S.busy = null; }
}
async function firstFrameTime() {   // <video>가 말하는 첫 프레임의 시각. 분석은 이 시계를 쓰므로 파일 속 시각과 맞춰야 한다. 못 재면 null
  if (!video.requestVideoFrameCallback) return null;
  const away = Math.min(0.5, S.dur / 2); let got = null, open = true;
  await seekTo(away);
  (function listen() { video.requestVideoFrameCallback((n, m) => { if (!open) return; if (m.mediaTime < away * 0.6) got = m.mediaTime; else listen(); }); })();   // 방금 떠나온 자리의 늦은 신호는 버린다
  await seekTo(0);
  for (let i = 0; i < 60 && got == null; i++) await new Promise(r => setTimeout(r, 25));
  open = false; return got;
}
async function exportFrames(h, keep) {
  const M = window.Mediabunny, input = new M.Input({ source: new M.BlobSource(S.file), formats: M.ALL_FORMATS });
  const vt = await input.getPrimaryVideoTrack(); if (!vt || !(await vt.canDecode())) throw new Error('이 영상은 풀 수 없음');
  const [w, hh] = outSize(), fps = S.fps || 30, bitrate = Math.round(w * hh * Math.min(60, Math.max(24, fps)) * 0.12);
  if (!(await M.canEncodeVideo('avc', { width: w, height: hh, quality: new M.Quality({ bitrate }) }))) throw new Error('H.264로 만들 수 없음');
  const first = await firstFrameTime(); if (first == null) throw new Error('첫 프레임 시각을 잴 수 없음');   // 시각이 어긋나면 가림이 얼굴을 비켜 간다. 확실하지 않으면 녹화 방식으로 간다
  const shift = first - (await vt.getFirstTimestamp());
  const src = document.createElement('canvas'); src.width = S.W; src.height = S.H; const sg = src.getContext('2d', { alpha: false });
  const ec = document.createElement('canvas'); ec.width = w; ec.height = hh; const eg = ec.getContext('2d', { alpha: false });
  const output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new M.BufferTarget() });
  let frames = 0;
  const conv = await M.Conversion.init({
    input, output, showWarnings: false,
    tracks: 'primary',   // 두 번째 영상 트랙이 있어도 가리지 않은 채 따라가지 않게 한다
    tags: {},            // 촬영 위치 같은 원본 정보는 옮기지 않는다
    video: { codec: 'avc', quality: new M.Quality({ bitrate }), keyFrameInterval: 2, forceTranscode: true, allowTransformationMetadata: false, processedWidth: w, processedHeight: hh,
      process: s => {
        const t = s.timestamp + shift; sg.setTransform(1, 0, 0, 1, 0, 0); s.draw(sg, 0, 0, S.W, S.H);
        pic = src; paintFrame(eg, w, t, false); pic = video; frames++;
        say(`만드는 중 ${Math.min(99, Math.round(t / S.dur * 100))}%`); if (h.frame) h.frame(t, ec);
        return ec;
      } },
    audio: keep ? {} : { discard: true },
  });
  if (!conv.isValid || !conv.utilizedTracks.includes(vt)) throw new Error('변환할 수 없음: ' + conv.discardedTracks.map(d => d.reason).join());
  if (keep && conv.discardedTracks.some(d => d.track.type === 'audio')) throw new Error('소리를 옮길 수 없음');   // 소리를 조용히 빼 버리지 않는다
  const watch = setInterval(() => { if (S.cancel) conv.cancel(); }, 100);
  try { await conv.execute(); } finally { clearInterval(watch); }
  return { blob: new Blob([output.target.buffer], { type: 'video/mp4' }), how: 'frames', frames, shift };
}
/* 예비 방식: 재생하면서 녹화 */
function pickMime(withAudio) {
  const list = withAudio
    ? ['video/mp4;codecs="avc1.640028,mp4a.40.2"', 'video/mp4;codecs="avc1.42E01E,mp4a.40.2"', 'video/webm;codecs="vp9,opus"', 'video/webm;codecs="vp8,opus"']
    : ['video/mp4;codecs="avc1.640028"', 'video/mp4;codecs="avc1.42E01E"', 'video/webm;codecs="vp9"', 'video/webm;codecs="vp8"'];
  list.push('video/mp4', 'video/webm');
  return list.find(m => MediaRecorder.isTypeSupported(m)) || '';
}
function audioGraph() {   // 영상 소리를 녹화용 선으로 뽑는다. 버튼을 누른 순간에 만들어야 브라우저가 허용한다.
  if (S.audio) { S.audio.ctx.resume(); return S.audio; }
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = ctx.createMediaElementSource(video), dest = ctx.createMediaStreamDestination(), mon = ctx.createGain();
  src.connect(dest); src.connect(mon); mon.connect(ctx.destination);
  return (S.audio = { ctx, dest, mon });
}
async function exportRecord(h, au) {
  const ec = document.createElement('canvas'), ectx = ec.getContext('2d'); [ec.width, ec.height] = outSize();
  const stream = ec.captureStream(30);
  if (au) { stream.addTrack(au.dest.stream.getAudioTracks()[0]); au.mon.gain.value = 0; } video.muted = !au;
  const mime = pickMime(!!au), chunks = [];
  try {
    const rec = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: Math.round(ec.width * ec.height * 30 * 0.12) });
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    const stopped = new Promise(r => rec.onstop = r);
    await seekTo(0);
    paintFrame(ectx, ec.width, 0, false);
    rec.start(1000);
    const ended = new Promise(r => {
      const fin = () => { video.removeEventListener('ended', fin); video.removeEventListener('pause', onPause); r(); };
      const onPause = () => { if (S.cancel) fin(); };
      video.addEventListener('ended', fin); video.addEventListener('pause', onPause);
    });
    const draw = (now, meta) => {
      if (S.busy !== 'export') return;
      const t = meta ? meta.mediaTime : video.currentTime;
      paintFrame(ectx, ec.width, t, false);
      say(`만드는 중 ${Math.round(t / S.dur * 100)}% · 이 화면을 열어 두세요`); if (h.frame) h.frame(t, ec);
      if (!video.ended && !S.cancel) nextFrame(draw);
    };
    nextFrame(draw);
    await video.play();
    await ended;
    await new Promise(r => setTimeout(r, 300));
    rec.stop(); await stopped;
    return { blob: new Blob(chunks, { type: (rec.mimeType || mime).split(';')[0] }), how: 'record' };
  } finally { stream.getTracks().forEach(t => t.kind === 'video' && t.stop()); }
}

/* ---------- 저장 ---------- */
let dlPromise = null;
function getDownloads() {
  if (!dlPromise && window.claude && window.claude.use) dlPromise = window.claude.use('downloads').catch(() => null);
  return Promise.race([dlPromise || Promise.resolve(null), new Promise(r => setTimeout(() => r(null), 5000))]);
}
getDownloads();
async function saveBlob(data, filename) {   // 저장 결과를 화면에 보여 줄 글로 돌려준다
  const dl = await getDownloads(), other = '여기서는 저장할 수 없습니다. 크롬에서 이 페이지를 열어 주세요.';
  if (dl) {
    try { await dl.save({ filename, data }); return '저장했습니다.'; }
    catch (e) { const c = e && e.code; return c === 'declined' ? '저장을 취소했습니다.' : c === 'rate_limited' ? '잠시 뒤에 다시 눌러 주세요.' : other; }
  }
  try { const u = URL.createObjectURL(new Blob([data])), a = document.createElement('a'); a.href = u; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); return '내려받기를 시작했습니다.'; }
  catch (e) { return other; }
}
const outName = () => (S.file.name.replace(/\.[^.]+$/, '') || (S.photo ? '사진' : '영상')).replace(/[^\p{L}\p{N} ._-]/gu, '_') + `_얼굴가림.${S.result.ext}`;

window.__faceTool = S; S.api = { opt, detectRegion, seekTo, shapeTile, paintFrame, masksAt, SHAPES }; // 점검용
return { S, EMOJI, PICKS, SURE_TIME, SAFE_SCALE, fmt, fmt1, nextFrame, seekTo, modelReady, hasPose: () => !!poseModel, kindOf, open, openPhoto, measure, probeFps, analyze, scanDoubts, saveDoubts, exportVideo, saveBlob, outName,
  sceneOf, sceneSpan, boxAt, inRange, segments, blocks, startOf, endOf, blockAt, maskRect, masksAt, paintFrame, findOverlaps, hitsAt,
  frameStart, remember, undo, setBlock, flip, addCut, firstEmoji };
};
