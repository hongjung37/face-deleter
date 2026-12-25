/* 얼굴 가림 도우미 — 모든 처리는 브라우저 안에서만 이뤄진다.
   흐름: 영상 불러오기 → 일정 간격으로 얼굴 검출 → 얼굴별 궤적(track)으로 묶기 →
         검수(가림/공개, 직접 가림) → 재생하면서 캔버스에 가려 그리고 MediaRecorder로 녹화 */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const video = $('src'), view = $('view'), vctx = view.getContext('2d');
const EMOJI = ['😀', '😎', '🥳', '🤗', '😺', '🐻', '🐼', '🐰'];
const PICKS = EMOJI.concat(['🐶', '🦊', '🐯', '🦁', '🐸', '🐵', '🐷', '🐨']);   // 사람별로 고를 수 있는 이모지. 얼굴을 잘 덮는 둥근 것만 둔다
const MAXGAP = 1.5;   // 이 시간 안에 다시 잡히면 같은 얼굴로 잇는다(초)
const SURE_TIME = 0.29;  // 자세 모델이 이 시간(초) 이상 머리로 봐야 사람으로 믿는다. 프레임 수로 세면 매 프레임 분석에서 0.07초짜리 착각도 통과한다
const SENS = { 1: 0.6, 2: 0.5, 3: 0.4, 4: 0.3, 5: 0.2 };
const HAS_FILTER = 'filter' in vctx;

const S = { file: null, url: null, dur: 0, W: 0, H: 0, tracks: [], manual: [], nextId: 1,
            busy: null, cancel: false, result: null, audio: null, drag: null, fps: 0, step: 0.2, hold: 0.24, sel: null, undo: [], frameT: null, overlaps: [], scenes: [] };

/* ---------- 작은 도구들 ---------- */
const fmt1 = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), x = (t % 60).toFixed(1); return m + ':' + x.padStart(4, '0'); };
const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60); return m + ':' + String(s).padStart(2, '0'); };
const nextFrame = cb => video.requestVideoFrameCallback
  ? video.requestVideoFrameCallback(cb) : requestAnimationFrame(t => cb(t, null));
function setPill(kind, text) { const p = $('modelPill'); p.className = 'pill ' + kind; p.textContent = text; }
function seekTo(t) {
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
modelReady.then(() => { setPill('ok', poseModel ? '검출 모델 준비됨' : '검출 모델 준비됨 (얼굴만)'); refreshButtons(); },
  e => { console.error(e); setPill('bad', '검출 모델을 불러오지 못했습니다'); });

/* ---------- 영상 불러오기 ---------- */
function loadFile(f) {
  if (!f) return;
  if (!f.type.startsWith('video/')) { $('analyzeMsg').textContent = '영상 파일만 열 수 있습니다.'; return; }
  if (S.busy) return;
  video.pause();
  if (S.url) URL.revokeObjectURL(S.url);
  Object.assign(S, { file: f, url: URL.createObjectURL(f), tracks: [], manual: [], nextId: 1, result: null, sel: null, undo: [], frameT: null, overlaps: [], scenes: [] });
  $('result').hidden = true;
  video.src = S.url; video.load();
}
video.addEventListener('loadedmetadata', async () => {
  S.dur = video.duration; S.W = video.videoWidth; S.H = video.videoHeight;
  if (!S.W || !isFinite(S.dur)) return videoError();
  const k = Math.min(1, 1280 / S.W);
  view.width = Math.round(S.W * k); view.height = Math.round(S.H * k);
  $('seek').max = S.dur; $('seek').value = 0;
  $('fileName').textContent = S.file.name;
  $('fileMeta').textContent = `${S.W}×${S.H} · ${fmt(S.dur)} · ${(S.file.size / 1048576).toFixed(1)}MB`;
  $('drop').hidden = true; $('player').hidden = false;
  $('analyzeMsg').textContent = '준비됐습니다.';
  renderLists(); refreshButtons();
  await seekTo(0); render();
  S.fps = 0; await probeFps();
  $('fileMeta').textContent += ` · ${Math.round(S.fps * 100) / 100}fps`;
});
async function probeFps() {   // 잠깐 소리 없이 재생해 프레임 간격을 잰다. 못 재면 30으로 본다.
  if (S.fps) return S.fps;
  if (!video.requestVideoFrameCallback || S.busy) return (S.fps = 30);
  S.busy = 'probe'; refreshButtons();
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
  S.busy = null; await seekTo(0); render(); refreshButtons();
  return S.fps;
}
function videoError() {
  $('drop').hidden = false; $('player').hidden = true; S.file = null;
  $('analyzeMsg').textContent = '이 브라우저가 열 수 없는 영상입니다. MP4(H.264)로 바꿔서 다시 넣어 주세요.';
  refreshButtons();
}
video.addEventListener('error', videoError);
$('pick').onclick = () => $('file').click();
$('another').onclick = () => { if (!S.busy) $('file').click(); };
$('file').onchange = e => { loadFile(e.target.files[0]); e.target.value = ''; };
const stage = document.querySelector('.stage');
stage.addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('over'); });
stage.addEventListener('dragleave', () => $('drop').classList.remove('over'));
stage.addEventListener('drop', e => { e.preventDefault(); $('drop').classList.remove('over'); loadFile(e.dataTransfer.files[0]); });

/* ---------- 얼굴 검출: 전체 화면 + 겹치는 타일로 작은 얼굴까지 ---------- */
const tile = document.createElement('canvas'); tile.width = tile.height = 512;
const tctx = tile.getContext('2d');
function regions(mode) {
  const W = S.W, H = S.H, R = [{ x: 0, y: 0, w: W, h: H }];
  if (mode === 'fast') return R;
  const s = Math.min(W, H), long = Math.max(W, H);
  if (long > s * 1.15) {
    const n = Math.max(2, Math.ceil(long / s * 1.5));
    for (let i = 0; i < n; i++) { const o = (long - s) * i / (n - 1); R.push(W >= H ? { x: o, y: 0, w: s, h: s } : { x: 0, y: o, w: s, h: s }); }
  }
  if (mode === 'fine') {
    const s2 = s * 0.6, st = s2 * 0.6;
    const cols = Math.ceil((W - s2) / st) + 1, rows = Math.ceil((H - s2) / st) + 1;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++)
      R.push({ x: cols > 1 ? (W - s2) * c / (cols - 1) : 0, y: rows > 1 ? (H - s2) * r / (rows - 1) : 0, w: s2, h: s2 });
  }
  return R;
}
async function detectRegion(r, minConf) {
  // S.memo는 점검용: 같은 장면·같은 영역의 검출 결과를 기억해 두고 다시 돌릴 때 재사용한다(평소에는 없음)
  const key = S.memo && [video.currentTime.toFixed(2), Math.round(r.x), Math.round(r.y), Math.round(r.w)].join('|');
  let raw = key && S.memo[key];
  if (!raw) {
    const k = 512 / Math.max(r.w, r.h);
    tctx.fillStyle = '#000'; tctx.fillRect(0, 0, 512, 512);
    tctx.drawImage(video, r.x, r.y, r.w, r.h, 0, 0, r.w * k, r.h * k);
    const dets = await faceapi.detectAllFaces(tile, new faceapi.SsdMobilenetv1Options({ minConfidence: S.memo ? 0.15 : minConf, maxResults: 100 }));
    raw = dets.map(d => ({ x: r.x + d.box.x / k, y: r.y + d.box.y / k, w: d.box.width / k, h: d.box.height / k, s: d.score }))
      .filter(b => b.w > 3 && b.h > 3);
    if (key) S.memo[key] = raw;
  }
  return raw.filter(b => b.s >= minConf).map(b => Object.assign({}, b));
}
const inter = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const iou = (a, b) => { const i = inter(a, b); return i / (a.w * a.h + b.w * b.h - i || 1); };
async function poseRegion(r) {   // 한 영역에서 최대 6명의 관절을 찾아 머리 상자(얼굴 크기 기준)로 바꾼다
  const key = S.memo && ['p', video.currentTime.toFixed(2), Math.round(r.x), Math.round(r.y), Math.round(r.w)].join('|');
  let raw = key && S.memo[key];
  if (!raw) {
    const k = 512 / Math.max(r.w, r.h), tf = faceapi.tf, u = 512 / k;
    tctx.fillStyle = '#000'; tctx.fillRect(0, 0, 512, 512);
    tctx.drawImage(video, r.x, r.y, r.w, r.h, 0, 0, r.w * k, r.h * k);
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
async function detectFrame(mode, minConf) {
  let all = [];
  const R = regions(mode);
  for (const r of R) all = all.concat(await detectRegion(r, minConf));
  if (poseModel && $('finder').value === 'head') {
    const sq = R.filter((r, i) => i > 0 && r.w === r.h && Math.abs(r.w - Math.min(S.W, S.H)) < 1);   // 자세는 정사각 타일(없으면 전체 화면)에서 찾는다
    for (const r of (sq.length ? sq : [R[0]])) all = all.concat(await poseRegion(r));
  }
  all.sort((a, b) => (b.p ? b.s : b.s + 1) - (a.p ? a.s : a.s + 1));   // 같은 머리가 둘 다 잡히면 얼굴 검출 상자를 쓴다
  // 손을 머리로 본 착각 골라내기: 더 확실한 사람의 손목 바로 옆에 잡힌 약한 자세 머리, 자세 확인이 없는 얼굴
  const poses = all.filter(d => d.p);
  const atWrist = (d, min) => poses.some(q => q !== d && q.ps >= min && (q.wr || []).some(w => Math.hypot(d.x + d.w / 2 - w[0], d.y + d.h / 2 - w[1]) < 0.8 * Math.max(d.w, d.h)));
  for (const d of poses) if (d.ps < 0.25 && atWrist(d, Math.max(0.3, 2 * d.ps))) d.sus = 1;
  const keep = [];
  for (const d of all) {
    const k = keep.find(k => iou(k, d) > 0.3 || inter(k, d) / Math.min(k.w * k.h, d.w * d.h) > 0.6
      || Math.hypot(k.x + k.w / 2 - d.x - d.w / 2, k.y + k.h / 2 - d.y - d.h / 2) < 0.6 * Math.max(k.w, k.h, d.w, d.h));
    if (!k) { if (d.p && !d.sus) d.ag = 1; keep.push(d); }
    else if (d.p && !d.sus) k.ag = 1;   // 얼굴 검출과 자세 모델이 같은 자리를 머리로 봤다는 표시
  }
  for (const d of keep) if (!d.p && !d.ag && atWrist(d, 0)) d.sus = 1;
  return keep;   // 의심스러운 자리도 버리지 않고 표시만 한다. 끝에서 '걸러낸 후보'로 보내 사람이 확인할 수 있게 한다
}

/* ---------- 장면 전환 찾기: 사람 기록이 다른 장면으로 이어지지 않게 한다 ---------- */
const sc = document.createElement('canvas'); sc.width = 32; sc.height = 18;
const sctx = sc.getContext('2d', { willReadFrequently: true }); sctx.imageSmoothingQuality = 'high';
function thumb() { sctx.drawImage(video, 0, 0, 32, 18); return sctx.getImageData(0, 0, 32, 18).data; }
function unlike(a, b) { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / (a.length / 4 * 3 * 255); }
const thumbAt = async t => { await seekTo(t); return thumb(); };
const CUT_MIN = 0.045;   // 화면이 이만큼(0~1) 달라졌을 때만 전환인지 자세히 본다
async function findCuts(lo, tl, hi, th, out) {   // 두 표본 사이에서 화면이 한 프레임 만에 바뀐 순간을 이분법으로 찾는다
  if (unlike(tl, th) < CUT_MIN || out.length > 6) return out;
  const f = 1 / (S.fps || 30), t0 = lo, a0 = tl, t1 = hi, a1 = th;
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
  wctx.drawImage(video, 0, 0, w, h);
  F = { d: wctx.getImageData(0, 0, w, h).data, w, h, k };
}
// 얼굴 상자에서 머리 상자를 어림한다: 1.4배로 키우고 머리카락 쪽으로 조금 올린다
function headBox(b) { const s = Math.max(b.w, b.h) * 1.4; return { x: b.x + b.w / 2 - s / 2, y: b.y + b.h / 2 - s * 0.58, w: s, h: s }; }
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
  const follow = +$('follow').value;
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
    g.drawImage(video, cx - s / 2, cy - s / 2, s, s, 0, 0, 88, 88);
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
    await seekTo(p.t);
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
  const mode = $('fpFilter').value;
  const T = mode === 'strong' ? { sure: 0.92, ver: 0.6, den: 0.5, flick: 0.85 } : { sure: 0.85, ver: 0.45, den: 0.35, flick: 0.75 };
  const todo = S.tracks.slice();
  for (let i = 0; i < todo.length; i++) {
    const tr = todo[i], dp = tr.pts.filter(p => !p.c), n = dp.length, span = dp[n - 1].t - dp[0].t;
    const asp = dp.map(p => p.w / p.h).sort((a, b) => a - b)[n >> 1];
    tr.density = n / (span / step + 1); tr.mean = dp.reduce((a, p) => a + p.s, 0) / n; tr.aspect = asp;
    tr.body = bodyFrac(tr); tr.verify = null; tr.weak = false; tr.reason = '';
    const fp = dp.filter(p => !p.p), bf = tr.bestF || 0;
    tr.pose = n - fp.length;
    const ag = tr.agree || 0, poseOn = poseModel && $('finder').value === 'head';
    const seen = Math.min(ag * step, span + step / 2 + 0.05);   // 전환 앞뒤로 촘촘히 본 표본이 시간을 부풀리지 않게 한다
    const poseOK = ag >= 2 && seen >= SURE_TIME && ag / n >= 0.25;   // 자세 모델이 충분한 시간 동안 머리로 확인한 사람은 그대로 믿는다
    if (mode === 'off') continue;
    let reason = ''; tr.short = false;
    if ((tr.sus || 0) * 2 > n && bf < T.sure) reason = '다른 사람의 손이 있는 자리';
    else if (!poseOK && !fp.length) { reason = '너무 잠깐만 잡힘'; tr.short = true; }
    else if (poseOn && ag === 0 && n >= 2 && tr.body >= 0.5) reason = '다른 사람 머리 아래 몸통 자리';   // 옷 무늬·소매를 얼굴로 본 경우
    else if (!poseOK) {
      if (bf < T.sure || S.verifyAll) {
        $('analyzeMsg').textContent = `후보 다시 확인 중 ${i + 1}/${todo.length}`;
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
async function backfill(step) {   // 처음 잡힌 때(또는 끊겼다 다시 잡힌 때)부터 시간을 거슬러 머리 무늬를 따라가, 늦게 시작하는 가림과 빈 구간을 채운다
  const limit = +$('follow').value, dt = Math.max(step, 0.066), cen = b => [b.x + b.w / 2, b.y + b.h / 2]; if (!limit) return;
  const list = S.tracks.filter(k => !k.weak && k.nDet * step >= SURE_TIME);
  for (let n = 0; n < list.length; n++) {
    const k = list[n], P = k.pts, add = [], s0 = k.sc ? S.scenes[k.sc - 1] + 0.5 / (S.fps || 30) : 0;   // 이 장면의 첫 프레임
    $('analyzeMsg').textContent = `빈 구간 채우는 중 ${n + 1}/${list.length}`;
    for (let i = 0; i < P.length; i++) {
      const prev = i ? P[i - 1] : null, b0 = P[i];
      if (b0.c || b0.t < s0 + 0.02 || (prev && b0.t - prev.t < 1.6 * step + 0.02)) continue;
      await seekTo(b0.t); grabFrame();
      const tpl = makeTpl(b0); let l = b0;
      for (let t = b0.t - dt; t > (prev ? prev.t + 0.01 : s0 - dt) && b0.t - t <= limit + 0.001; t -= dt) {
        const tt = Math.max(s0, t); await seekTo(tt); grabFrame();
        const b = coast(l, tpl); if (!b) break;
        const [x, y] = cen(b); if (x < 0 || y < 0 || x > S.W || y > S.H) break;
        if (k.sigM && simSig(k.sigM, grabSig(b)) < 0.45) break;
        if (S.tracks.some(o => { if (o === k || o.weak) return false; const q = boxAt(o, tt); if (!q) return false;
          const [qx] = cen(q); return iou(q, b) > 0.4 || (Math.abs(x - qx) < 1.2 * q.w && y > q.y + q.h && y - q.y - q.h < 5 * q.h && b.w >= 0.7 * q.w); })) break;
        l = { t: tt, x: b.x, y: b.y, w: b.w, h: b.h, s: b.s, c: 1, back: 1 }; add.push(l);
        if (tt === s0) break;
      }
    }
    if (add.length) k.pts = P.concat(add).sort((a, b) => a.t - b.t);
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
function maskRect(b) {
  const head = $('area').value === 'head', f = Math.max(b.w, b.h), s = f * +$('maskScale').value * (head ? 1.12 : 1);
  return { x: b.x + b.w / 2 - s / 2, y: b.y + b.h / 2 - s / 2 - (head ? 0.1 * f : 0), w: s, h: s };
}

/* ---------- 가려 그리기 ---------- */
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
  const v = visible(r); if (v) g.drawImage(video, v.x, v.y, v.w, v.h, (v.x - r.x) / r.w * W, (v.y - r.y) / r.h * H, v.w / r.w * W, v.h / r.h * H);
}
function paintCover(ctx, r, style, k, kind) {   // 블러·모자이크·단색을 모양과 페더에 맞춰 그린다
  if (!visible(r)) return;
  let name = $('shape').value; if (kind === 'merged' && name === 'oval') name = 'circle';   // 둘을 합친 가림은 폭이 좁은 타원으로 그리지 않는다
  const { c: tile, O } = shapeTile(name, +$('feather').value / 100 * 0.4, kind === 'manual');
  const R = { x: r.x + r.w / 2 - r.w * O[0], y: r.y + r.h / 2 - r.h * O[1], w: 2 * r.w * O[0], h: 2 * r.h * O[1] }, v = visible(R);
  const full = Math.max(R.w, R.h) * k, q = Math.min(1, (style === 'mosaic' ? 1400 : 144) / full) * k;   // 블러는 작게 그려 늘려도 같아 보인다
  const LW = Math.max(2, Math.ceil(R.w * q)), LH = Math.max(2, Math.ceil(R.h * q));
  const [lay, layG] = scratch(Math.max(LW, LH));
  layG.globalCompositeOperation = 'source-over'; layG.filter = 'none'; layG.clearRect(0, 0, lay.width, lay.height);
  if (style === 'solid') { layG.fillStyle = '#1b2420'; layG.fillRect(0, 0, LW, LH); }
  else {
    avgG.clearRect(0, 0, 4, 4); avgG.drawImage(video, v.x, v.y, v.w, v.h, 0, 0, 4, 4);   // 맨 아래에 평균색을 깔아, 화면 가장자리에서도 원본이 비치지 않게 한다
    layG.imageSmoothingEnabled = true; layG.drawImage(avgC, 0, 0, LW, LH);
    if (style === 'blur' && HAS_FILTER) {
      const rad = Math.max(6, Math.max(r.w, r.h) * BLUR[$('blurPower').value]), m = 2 * rad, B = { x: R.x - m, y: R.y - m, w: R.w + 2 * m, h: R.h + 2 * m };
      layG.save(); layG.filter = `blur(${(rad * q).toFixed(1)}px)`; layG.translate(-m * q, -m * q); spill(layG, B.w * q, B.h * q, B); layG.restore();
    } else {
      const cell = style === 'blur' ? Math.max(6, Math.max(r.w, r.h) * BLUR[$('blurPower').value]) * 1.4 : Math.max(r.w, r.h) / +$('cells').value;
      const nx = Math.min(48, Math.ceil(R.w / cell)), ny = Math.min(48, Math.ceil(R.h / cell)), G = { x: R.x, y: R.y, w: nx * cell, h: ny * cell };
      cellG.clearRect(0, 0, 48, 48); cellG.drawImage(avgC, 0, 0, nx, ny); spill(cellG, nx, ny, G);
      layG.imageSmoothingEnabled = style === 'blur'; layG.drawImage(cellC, 0, 0, nx, ny, 0, 0, G.w * q, G.h * q); layG.imageSmoothingEnabled = true;
    }
  }
  layG.globalCompositeOperation = 'destination-in'; layG.drawImage(tile, 0, 0, LW, LH);
  const was = ctx.imageSmoothingQuality; ctx.imageSmoothingQuality = 'high'; ctx.drawImage(lay, 0, 0, LW, LH, R.x, R.y, R.w, R.h); ctx.imageSmoothingQuality = was;
}
function paintMask(ctx, r, style, emoji, k, kind) {
  // 이모지는 모자이크 위에 얹어 빈틈으로 얼굴이 비치지 않게 한다(끌 수 있음)
  if (style !== 'emoji') paintCover(ctx, r, style, k, kind);
  else {
    if ($('emojiMosaic').value === 'on' || kind === 'manual') paintCover(ctx, r, 'mosaic', k, kind);   // 직접 그린 네모는 이모지만으로 다 덮이지 않는다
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
const emojiFor = tr => { if (tr.emoji) return tr.emoji; const v = $('emojiPick').value; return v === 'mix' ? EMOJI[tr.id % EMOJI.length] : v; };
function paintFrame(ctx, cw, t, editing) {
  const k = cw / S.W;
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.drawImage(video, 0, 0, S.W, S.H);
  const style = $('maskStyle').value;
  for (const m of masksAt(t)) paintMask(ctx, m.r, style, emojiFor(m.tr), k, m.all.length > 1 ? 'merged' : '');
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
function outline(ctx, r, k, color, label, solid) {
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = 2 / k; ctx.setLineDash(solid ? [] : [8 / k, 6 / k]);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  if (label) { ctx.setLineDash([]); ctx.font = `600 ${13 / k}px sans-serif`; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillStyle = color; ctx.fillText(label, r.x, r.y - 3 / k); }
  ctx.restore();
}
function render(t) {
  if (!S.W) return;
  if (t == null) t = video.currentTime;
  paintFrame(vctx, view.width, t, true);
  $('seek').value = t; $('clock').textContent = fmt1(t) + ' / ' + fmt1(S.dur);
  drawStrip(t); refreshEditBar(t);
}

/* ---------- 분석 실행 ---------- */
async function analyze() {
  if (S.busy === 'analyze') { S.cancel = true; return; }
  if (S.busy || !S.file) return;
  await modelReady;
  video.pause(); S.busy = 'analyze'; S.cancel = false; S.tracks = []; S.nextId = 1; S.sel = null; S.undo = []; S.scenes = [];
  $('result').hidden = true; S.result = null;
  refreshButtons(); renderLists();
  const iv = $('interval').value, mode = $('precision').value, conf = SENS[$('sens').value];
  const perFrame = iv === 'frame', step = S.step = perFrame ? 1 / (S.fps || 30) : +iv;
  S.hold = Math.min(0.3, Math.max(0.1, step * 1.2));   // 앞뒤 유지 시간: 분석 간격만큼만. 길면 시작 부분에서 가림이 멈춰 보인다
  const N = Math.max(1, perFrame ? Math.floor(S.dur / step) : Math.floor(S.dur / step) + 1), bar = $('analyzeBar');
  bar.hidden = false; const t0 = performance.now(), f = 1 / (S.fps || 30);
  const look = async t => { await seekTo(t); grabFrame(); assign(t, await detectFrame(mode, conf)); };
  let pt = null, pth = null;
  try {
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
      await look(t);
      bar.value = (i + 1) / N; render(t);
      const el = (performance.now() - t0) / 1000, left = el / (i + 1) * (N - i - 1);
      $('analyzeMsg').textContent = `${Math.round((i + 1) / N * 100)}% · 남은 시간 약 ${fmt(left)}`;
      if (i % 10 === 9) renderLists();
    }
    await classifyAll(step);
    const kept = S.tracks.filter(t => !t.weak).length, weak = S.tracks.length - kept;
    F = null;
    $('analyzeMsg').textContent = (S.cancel ? '중단했습니다. 찾은 데까지: ' : '끝났습니다. ') + (S.scenes.length ? `장면 ${S.scenes.length + 1}개, ` : '') + `${kept}명` + (weak ? `, 걸러낸 후보 ${weak}개.` : '.');
  } catch (e) {
    console.error(e); $('analyzeMsg').textContent = '분석 중 문제가 생겼습니다. 다시 눌러 주세요.';
  }
  bar.hidden = true; S.busy = null;
  renderLists(); refreshButtons();
  await seekTo(0); render();
}
$('analyze').onclick = analyze;

/* ---------- 검수 목록 ---------- */
function faceRow(tr, label, sub) {
  const li = document.createElement('li');
  if (S.sel === tr) li.className = 'sel';
  const th = document.createElement('canvas'); th.width = th.height = 88;
  if (tr.thumb) th.getContext('2d').drawImage(tr.thumb, 0, 0);
  const pick = document.createElement('button'); pick.type = 'button'; pick.className = 'pick'; pick.title = '선택하고 나온 곳으로 이동';
  const who = document.createElement('span'); who.className = 'who'; who.textContent = tr.emoji ? `${label} ${tr.emoji}` : label;
  const sp = document.createElement('span'); sp.textContent = sub; who.appendChild(sp);
  pick.append(th, who);
  pick.onclick = async () => {
    if (S.busy) return; video.pause(); S.sel = tr;
    const t = video.currentTime; if (!boxAt(tr, t)) await seekTo(tr.bestT);
    renderLists(); render();
  };
  const b = document.createElement('button'); b.type = 'button'; b.className = 'tog' + (tr.masked ? '' : ' open');
  b.textContent = tr.masked ? '가림' : (tr.weak ? '안 가림' : '공개'); b.setAttribute('aria-pressed', String(tr.masked));
  b.onclick = () => { if (S.busy) return; remember(); tr.masked = !tr.masked; if (tr.masked) tr.offs = []; renderLists(); render(); };
  li.append(pick, b); return li;
}
const spanText = k => {
  const B = blocks(k), n = segments(k).length, off = B.filter(q => !q.on).length;
  return `${fmt1(startOf(k))} – ${fmt1(endOf(k))}` + (n > 1 ? ` · ${n}번 나옴` : '') + (off && (k.masked || k.t0 != null) ? ` · ${off}구간 꺼짐` : '');
};
const labelOf = x => {
  if (x.t0 != null) return `직접 가림 ${S.manual.indexOf(x) + 1}`;
  const list = S.tracks.filter(t => !!t.weak === !!x.weak).sort((a, b) => a.pts[0].t - b.pts[0].t);
  return `${x.weak ? '후보' : '사람'} ${list.indexOf(x) + 1}`;
};
const inScene = i => S.tracks.filter(k => k.sc === i && !k.weak);
const sceneOn = i => inScene(i).some(k => k.masked && blocks(k).some(q => q.on));
function flipScene(i) {   // 한 장면의 사람을 모두 끄거나 모두 가린다
  const L = inScene(i); if (S.busy || !L.length) return;
  remember(); const on = !sceneOn(i); for (const k of L) { k.masked = on; if (on) k.offs = []; }
  renderLists(); render();
}
function sceneHead(i) {
  const li = document.createElement('li'), [a, b] = sceneSpan(i); li.className = 'sceneHead';
  const go = document.createElement('button'); go.type = 'button'; go.className = 'pick'; go.title = '이 장면의 첫 프레임으로 이동';
  go.textContent = `장면 ${i + 1} · ${fmt1(a)} – ${fmt1(b)} · ${inScene(i).length}명`; go.onclick = () => goScene(i);
  const sw = document.createElement('button'); sw.type = 'button'; sw.className = 'tog open'; sw.textContent = sceneOn(i) ? '장면 끄기' : '장면 가리기'; sw.onclick = () => flipScene(i);
  li.append(go, sw); return li;
}
function goScene(i) { if (S.busy || i < 0 || i > S.scenes.length) return; video.pause(); video.currentTime = i ? S.scenes[i - 1] + 0.5 / (S.fps || 30) : 0; }
function refreshScenes(t) {
  const n = S.scenes.length, i = sceneOf(t), [a, b] = sceneSpan(i), P = inScene(i).length;
  $('sceneRow').hidden = !n; if (!n) return;
  $('sceneMsg').textContent = `장면 ${i + 1}/${n + 1} (${fmt1(a)} – ${fmt1(b)}) · ${P}명`;
  $('sceneOff').textContent = P && !sceneOn(i) ? '이 장면 모두 가리기' : '이 장면 모두 끄기';
  $('sceneOff').disabled = !!S.busy || !P; $('prevSc').disabled = !!S.busy || !i; $('nextSc').disabled = !!S.busy || i >= n;
}
$('sceneOff').onclick = () => flipScene(sceneOf(video.currentTime));
$('prevSc').onclick = () => goScene(sceneOf(video.currentTime) - 1); $('nextSc').onclick = () => goScene(sceneOf(video.currentTime) + 1);
function renderLists() {
  const list = $('faceList'), wl = $('weakList'); list.textContent = ''; wl.textContent = '';
  const tracks = S.tracks.slice().sort((a, b) => a.pts[0].t - b.pts[0].t);
  const faces = tracks.filter(t => !t.weak), weak = tracks.filter(t => t.weak);
  let head = -1;
  faces.forEach((tr, i) => {
    if (S.scenes.length && tr.sc !== head) list.appendChild(sceneHead(head = tr.sc));
    list.appendChild(faceRow(tr, `사람 ${i + 1}`, spanText(tr)));
  });
  weak.forEach((tr, i) => wl.appendChild(faceRow(tr, `후보 ${i + 1}`, `${S.scenes.length ? `장면 ${tr.sc + 1} · ` : ''}${spanText(tr)} · ${tr.reason}`)));
  $('weakBox').hidden = !weak.length; $('weakSum').textContent = `걸러낸 후보 ${weak.length}개`;
  const ml = $('manualList'); ml.textContent = '';
  S.manual.forEach((m, i) => {
    const li = document.createElement('li'); if (S.sel === m) li.className = 'sel';
    const pick = document.createElement('button'); pick.type = 'button'; pick.className = 'pick'; pick.title = '선택하고 그 시점으로 이동';
    const box = document.createElement('canvas'); box.width = box.height = 88;
    const who = document.createElement('span'); who.className = 'who'; who.textContent = `직접 가림 ${i + 1}${m.emoji ? ' ' + m.emoji : ''}`;
    const sp = document.createElement('span'); sp.textContent = spanText(m); who.appendChild(sp);
    pick.append(box, who);
    pick.onclick = async () => { if (S.busy) return; video.pause(); S.sel = m; const t = video.currentTime; if (t < m.t0 || t > m.t1) await seekTo(m.t0 + 0.01); renderLists(); render(); };
    const b = document.createElement('button'); b.type = 'button'; b.className = 'tog open'; b.textContent = '삭제';
    b.onclick = () => { remember(); S.manual.splice(S.manual.indexOf(m), 1); if (S.sel === m) S.sel = null; renderLists(); render(); };
    li.append(pick, b); ml.appendChild(li);
  });
  const open = faces.filter(t => !t.masked).length, part = faces.filter(t => t.masked && blocks(t).some(q => !q.on)).length;
  $('faceSummary').textContent = S.tracks.length || S.manual.length
    ? `${S.scenes.length ? `장면 ${S.scenes.length + 1}개. 같은 사람도 장면마다 따로 셉니다. ` : ''}${faces.length}명 중 ${faces.length - open}명 가림, ${open}명 공개${part ? `, ${part}명은 일부 구간만 꺼짐` : ''}. 직접 가림 ${S.manual.length}곳.`
    : '얼굴 찾기를 마치면 여기에 목록이 나옵니다.';
  $('faceSummary').className = 'note' + (open || part ? ' warn' : '');
  S.overlaps = S.busy ? [] : findOverlaps();
  drawStrip(); refreshEditBar();
}
function findOverlaps() {   // 가림 둘이 머리 하나 거리 안에 든 구간. 누군가 가려지거나 옮겨붙기 쉬운 곳이라 따로 검수하게 한다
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
function refreshOverlaps(t) {
  const O = S.overlaps || [], n = O.length, i = O.findIndex(([a, b]) => t >= a - 0.03 && t <= b + 0.03);
  $('overlapRow').hidden = !n;
  $('overlapMsg').textContent = i >= 0 ? `겹친 구간 ${i + 1}/${n} (${fmt1(O[i][0])} – ${fmt1(O[i][1])}). 얼굴이 드러난 사람이 없는지 보세요.` : `가림이 겹친 구간 ${n}곳. 누락이 생기기 쉬우니 이곳만은 확인하세요.`;
  $('prevOv').disabled = !!S.busy || !O.some(([a]) => a < t - 0.06); $('nextOv').disabled = !!S.busy || !O.some(([a]) => a > t + 0.03);
}
$('prevOv').onclick = () => { const t = video.currentTime, q = (S.overlaps || []).filter(([a]) => a < t - 0.06).pop(); if (q && !S.busy) { video.pause(); video.currentTime = q[0]; } };
$('nextOv').onclick = () => { const t = video.currentTime, q = (S.overlaps || []).find(([a]) => a > t + 0.03); if (q && !S.busy) { video.pause(); video.currentTime = q[0]; } };
function drawStrip(t) {
  const c = $('strip'), g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  if (!S.dur) return;
  if (t == null) t = video.currentTime;
  const X = t => t / S.dur * c.width;
  const sel = S.sel, TOP = 9, H = sel ? c.height * 0.42 : c.height;
  for (const tr of S.tracks) {
    if (tr.weak && !tr.masked) continue;
    for (const q of blocks(tr)) { g.fillStyle = tr.masked && q.on ? 'rgba(98,199,156,.32)' : 'rgba(240,160,100,.7)'; g.fillRect(X(q.a), TOP, Math.max(2, X(q.b) - X(q.a)), H - TOP); }
  }
  g.fillStyle = 'rgba(255,255,255,.55)';
  for (const m of S.manual) if (m !== sel) for (const q of blocks(m)) if (q.on) g.fillRect(X(q.a), H - 6, Math.max(2, X(q.b) - X(q.a)), 6);
  if (sel) {   // 아래 줄: 선택한 사람의 블록. 켜진 곳은 채우고 꺼진 곳은 테두리만
    const y = H + 5, h = c.height - y - 2, whole = sel.t0 != null || sel.masked;
    for (const q of blocks(sel)) {
      const x = X(q.a) + 1.5, w = Math.max(3, X(q.b) - X(q.a) - 3), now = t >= q.a && t < q.b;
      if (whole && q.on) { g.fillStyle = now ? '#7fe0b6' : '#4aa67f'; g.fillRect(x, y, w, h); }
      else { g.strokeStyle = now ? '#ffc08a' : '#b98256'; g.lineWidth = 3; g.setLineDash([8, 6]); g.strokeRect(x + 1.5, y + 1.5, Math.max(1, w - 3), h - 3); g.setLineDash([]); }
    }
  }
  g.fillStyle = '#ffd34d'; for (const [a, b] of S.overlaps || []) g.fillRect(X(a), 0, Math.max(5, X(b) - X(a)), TOP - 3);   // 맨 윗줄: 가림이 겹친 구간
  g.fillStyle = '#0f1512'; for (const q of S.scenes) g.fillRect(X(q) - 4, 0, 8, c.height);
  g.fillStyle = '#9db8ff'; for (const q of S.scenes) g.fillRect(X(q) - 1.5, 0, 3, c.height);   // 장면 전환
  g.fillStyle = '#ffffff'; g.fillRect(X(t) - 1.5, 0, 3, c.height);
  refreshOverlaps(t); refreshScenes(t);
}
{ let on = false; const go = e => { const r = $('strip').getBoundingClientRect(); video.currentTime = Math.min(S.dur, Math.max(0, (e.clientX - r.left) / r.width * S.dur)); };
  $('strip').addEventListener('pointerdown', e => { if (S.busy || !S.dur) return; on = true; video.pause(); $('strip').setPointerCapture(e.pointerId); go(e); });
  $('strip').addEventListener('pointermove', e => { if (on) go(e); });
  for (const ev of ['pointerup', 'pointercancel']) $('strip').addEventListener(ev, () => { on = false; }); }

/* ---------- 구간 편집: 언제부터 언제까지 가릴지, 나누기, 되돌리기 ---------- */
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
  const u = S.undo.pop(); if (!u || S.busy) return;
  const back = ([o, c]) => { for (const k of Object.keys(o)) if (!(k in c)) delete o[k]; return Object.assign(o, c); };
  S.tracks = u.tracks.map(back); S.manual = u.manual.map(back); S.sel = u.sel;
  renderLists(); render();
}
const later = (x, f) => { if (!x || S.busy) return; remember(); f(x); renderLists(); render(); };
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
$('togBlock').onclick = () => { const x = S.sel, q = x && blockAt(x, video.currentTime); if (q) later(x, () => flip(x, q)); };
$('cut').onclick = () => { const x = S.sel, t = frameStart() - 0.002, q = x && blockAt(x, video.currentTime); if (q && t > q.a + 0.01) later(x, () => addCut(x, t)); };
function offPart(after) {   // 지금 블록을 여기서 자르고 앞쪽 또는 뒤쪽만 끈다. 다른 구간은 건드리지 않는다
  const x = S.sel, t = frameStart() - 0.002, q = x && blockAt(x, video.currentTime); if (!q || !q.on || t <= q.a + 0.01) return;
  later(x, () => { addCut(x, t); setBlock(x, after ? t : q.a, after ? q.b : t, false); });
}
$('offBefore').onclick = () => offPart(false); $('offAfter').onclick = () => offPart(true);
$('extend').onclick = () => {   // 가림이 없는 시점이면, 가장 가까운 구간을 지금 화면까지 늘린다(위치는 그 구간의 끝자리 그대로)
  const x = S.sel, f = frameStart(); if (!x || blockAt(x, video.currentTime) || (x.t0 == null && x.sc !== sceneOf(f))) return;
  later(x, () => {
    if (x.t0 != null) { if (f < x.t0) { setBlock(x, f - 0.002, x.t0, true); x.t0 = Math.max(0, f - 0.002); } else { setBlock(x, x.t1, f + 0.03, true); x.t1 = Math.min(S.dur, f + 0.03); } return; }
    const P = x.pts.slice(); let i = P.findIndex(p => p.t > f); if (i < 0) i = P.length;
    const prev = P[i - 1], next = P[i], back = !next || (prev && f - prev.t <= next.t - f), src = back ? prev : next;
    const add = { t: f, x: src.x, y: src.y, w: src.w, h: src.h, s: 0, c: 1, user: 1 };
    if (back) add.bridge = true; else P[i] = Object.assign({}, next, { bridge: true });
    P.splice(i, 0, add); x.pts = P; setBlock(x, Math.min(f, src.t) - 0.002, Math.max(f, src.t), true);
  });
};
let chipKey = '';
function refreshChips(x, t) {   // 나온 구간 목록: 누르면 그 구간으로 가고, 스위치로 켜고 끈다
  const B = x ? blocks(x) : [], whole = x && (x.t0 != null || x.masked), key = x ? [labelOf(x), whole, S.busy, ...B.map(q => `${q.a.toFixed(3)},${q.b.toFixed(3)},${q.on}`)].join('|') : '';
  const box = $('chips');
  if (key !== chipKey) {
    chipKey = key; box.textContent = '';
    B.forEach((q, i) => {
      const on = whole && q.on, chip = document.createElement('div'); chip.className = 'chip' + (on ? '' : ' off');
      const go = document.createElement('button'); go.type = 'button'; go.className = 'go'; go.textContent = `${fmt1(q.a)} – ${fmt1(q.b)}`; go.title = '이 구간으로 이동';
      go.onclick = () => { if (S.busy) return; video.pause(); video.currentTime = Math.min(S.dur - 0.001, q.a + 0.012); };
      const sw = document.createElement('button'); sw.type = 'button'; sw.className = 'sw'; sw.textContent = on ? '켜짐' : '꺼짐'; sw.disabled = !!S.busy;
      sw.setAttribute('aria-pressed', String(!!on)); sw.setAttribute('aria-label', `${i + 1}번째 구간 가림`);
      sw.onclick = () => later(x, () => flip(x, q));
      chip.append(go, sw); box.appendChild(chip);
    });
  }
  B.forEach((q, i) => box.children[i].classList.toggle('now', t >= q.a && t < q.b));
}
function firstEmoji(text) {   // 입력한 글자에서 이모지 하나만 꺼낸다
  const list = window.Intl && Intl.Segmenter ? [...new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(text)].map(x => x.segment) : [...text];
  return list.find(c => /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(c)) || '';
}
function setEmoji(v) { const x = S.sel; if (!x || S.busy || (x.emoji || '') === v) return; remember(); if (v) x.emoji = v; else delete x.emoji; renderLists(); render(); }
for (const v of [''].concat(PICKS)) {
  const b = document.createElement('button'); b.type = 'button'; b.className = 'emo' + (v ? '' : ' base'); b.dataset.v = v; b.textContent = v || '기본';
  b.title = v ? '이 사람에게 쓰기' : '오른쪽 설정의 이모지를 따릅니다'; b.onclick = () => setEmoji(v); $('emojiBtns').appendChild(b);
}
$('emojiAny').addEventListener('input', e => { if (e.isComposing) return; const v = firstEmoji(e.target.value); if (v) { setEmoji(v); e.target.value = ''; } $('emojiHint').hidden = !!v || !e.target.value; });
$('emojiAny').addEventListener('blur', e => { e.target.value = ''; $('emojiHint').hidden = true; });
function refreshEmoji(x) {
  const show = !!x && $('maskStyle').value === 'emoji'; $('emojiRow').hidden = !show; if (!show) return;
  const now = x.emoji || ''; let known = false;
  for (const b of $('emojiBtns').children) { const on = b.dataset.v === now; known = known || on; b.setAttribute('aria-pressed', String(on)); b.disabled = !!S.busy; }
  $('emojiBtns').firstChild.textContent = x.t0 != null ? '모자이크' : '기본';
  $('emojiAny').disabled = !!S.busy; $('emojiAny').placeholder = known ? '다른 이모지' : `지금 ${now}`;
}
function refreshEditBar(t) {
  const x = S.sel, bar = $('editBar'); $('undo').disabled = !!S.busy || !S.undo.length;
  if (t == null) t = video.currentTime;
  bar.classList.toggle('idle', !x); $('editActs').hidden = $('chips').hidden = !x;
  $('editWho').textContent = x ? labelOf(x) : '선택한 가림 없음';
  $('editSpan').textContent = x ? spanText(x) : '화면의 가림이나 오른쪽 목록에서 고르세요.';
  refreshChips(x, t); refreshEmoji(x);
  const off = !x || !!S.busy, q = x && blockAt(x, t), whole = x && (x.t0 != null || x.masked), on = q && whole && q.on;
  $('editTog').disabled = off; $('editTog').textContent = x && x.t0 != null ? '삭제' : x && !x.masked ? '모든 구간 가리기' : '모든 구간 끄기';
  $('togBlock').disabled = off || !q; $('togBlock').textContent = !q ? '여기에는 가림이 없음' : on ? '이 구간 끄기' : '이 구간 가리기';
  const inside = q && t > q.a + 0.02;
  $('cut').disabled = off || !inside; $('offBefore').disabled = $('offAfter').disabled = off || !inside || !on;
  const other = x && x.t0 == null && x.sc !== sceneOf(t);
  $('extend').hidden = !x || !!q; $('extend').disabled = off || other; $('extend').textContent = other ? '다른 장면의 사람입니다' : '가까운 가림을 여기까지 늘리기';
  $('resetSpan').disabled = off || !((x.cuts || []).length || (x.offs || []).length);
}
$('undo').onclick = undo;
$('resetSpan').onclick = () => later(S.sel, x => { x.cuts = []; x.offs = []; });
$('editTog').onclick = () => {
  const x = S.sel; if (!x || S.busy) return; remember();
  if (x.t0 != null) { S.manual.splice(S.manual.indexOf(x), 1); S.sel = null; } else { x.masked = !x.masked; if (x.masked) x.offs = []; }
  renderLists(); render();
};
document.addEventListener('keydown', e => {
  if (e.target.id === 'emojiAny') return;
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && S.undo.length && !S.busy) { e.preventDefault(); undo(); }
});
$('maskAll').onclick = () => { remember(); S.tracks.forEach(t => { if (!t.weak) { t.masked = true; t.offs = []; } }); renderLists(); render(); };
const stepFrame = dir => { if (S.busy || !S.file) return; video.pause(); video.currentTime = Math.min(Math.max(0, video.currentTime + dir / (S.fps || 30)), S.dur); };
$('prevF').onclick = () => stepFrame(-1); $('nextF').onclick = () => stepFrame(1);
$('diag').onclick = async () => {   // 튜닝용 기록: 위치·점수·판정만 담고 영상이나 얼굴 이미지는 넣지 않는다
  const r2 = x => x == null ? null : Math.round(x * 100) / 100;
  const data = { video: { w: S.W, h: S.H, dur: r2(S.dur), fps: r2(S.fps) },
    scenes: S.scenes.map(r2),
    settings: { precision: $('precision').value, interval: $('interval').value, sens: $('sens').value, filter: $('fpFilter').value, follow: $('follow').value, cells: $('cells').value, blur: $('blurPower').value, shape: $('shape').value, feather: $('feather').value, area: $('area').value, finder: $('finder').value },
    tracks: S.tracks.map(t => { const m = t.pts[t.pts.length >> 1]; return { id: t.id, n: t.pts.length, t0: r2(t.pts[0].t), t1: r2(t.pts[t.pts.length - 1].t),
      parts: t.parts, pose: t.pose || 0, agree: t.agree || 0, followed: t.pts.filter(p => p.c).length, best: r2(t.best), mean: r2(t.mean), density: r2(t.density), aspect: r2(t.aspect), body: r2(t.body), verify: r2(t.verify), hand: t.sus || 0, cuts: (t.cuts || []).map(r2), offs: (t.offs || []).map(o => o.map(r2)),
      box: [m.x, m.y, m.w, m.h].map(Math.round), filtered: !!t.weak, reason: t.reason || '', maskedByUser: t.masked }; }) };
  const msg = $('diagMsg'), dl = await getDownloads();
  if (!dl) { msg.textContent = '여기서는 저장할 수 없습니다.'; return; }
  try { await dl.save({ filename: '얼굴가림_진단기록.json', data: JSON.stringify(data, null, 1) }); msg.textContent = '저장했습니다. 이 파일을 대화에 올려 주세요.'; }
  catch (e) { msg.textContent = e && e.code === 'declined' ? '저장을 취소했습니다.' : '저장하지 못했습니다.'; }
};
function refreshStyle() {
  const st = $('maskStyle').value, mosaic = st === 'mosaic' || (st === 'emoji' && $('emojiMosaic').value === 'on'), n = +$('cells').value, b = +$('blurPower').value;
  $('emojiField').hidden = $('emojiMosaicField').hidden = st !== 'emoji';
  $('cellField').hidden = !mosaic; $('blurField').hidden = st !== 'blur';
  $('shapeField').hidden = $('featherField').hidden = st === 'emoji' && !mosaic; $('featherVal').textContent = `${$('feather').value}%`;
  $('cellVal').textContent = `${n}칸`; $('blurVal').textContent = ['', '약하게', '조금 약하게', '보통', '강하게', '아주 강하게'][b];
  const weak = (st === 'mosaic' && n > 8) || (st === 'blur' && b < 3);
  $('styleWarn').hidden = !weak;
  $('styleWarn').textContent = st === 'blur' ? '이 정도 블러는 아는 사람이 알아볼 수 있습니다. 공개할 영상이면 보통 이상으로 하세요.' : '칸이 잘아서 아는 사람이 알아볼 수 있습니다. 공개할 영상이면 8칸 이하로 하세요.';
}
for (const id of ['maskStyle', 'emojiPick', 'emojiMosaic', 'cells', 'blurPower', 'shape', 'feather', 'maskScale', 'area']) $(id).addEventListener('input', () => { refreshStyle(); if (!S.busy) render(); });
refreshStyle();

/* ---------- 화면 조작: 클릭은 가림/공개, 드래그는 직접 가림 ---------- */
const toVideo = e => { const r = view.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * S.W, y: (e.clientY - r.top) / r.height * S.H }; };
let down = null;
view.addEventListener('pointerdown', e => { if (S.busy) return; down = toVideo(e); view.setPointerCapture(e.pointerId); });
view.addEventListener('pointermove', e => {
  if (!down) return; const p = toVideo(e);
  if (Math.hypot(p.x - down.x, p.y - down.y) * view.width / S.W > 6) {
    S.drag = { x: Math.min(p.x, down.x), y: Math.min(p.y, down.y), w: Math.abs(p.x - down.x), h: Math.abs(p.y - down.y) };
    render();
  }
});
view.addEventListener('pointerup', e => {
  if (!down) return; const p = toVideo(e), t = video.currentTime;
  if (S.drag) {
    const span = $('manualSpan').value;
    const m = Object.assign({}, S.drag, span === 'all' ? { t0: 0, t1: S.dur } : { t0: Math.max(sceneSpan(sceneOf(t))[0], t - span / 2), t1: Math.min(sceneSpan(sceneOf(t))[1], t + span / 2) });
    if (m.w > 4 && m.h > 4) { remember(); S.manual.push(m); S.sel = m; }
    S.drag = null;
  } else {
    const hits = [], inside = r => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
    for (const m of S.manual) if (t >= m.t0 && t <= m.t1 && inside(m)) hits.push([m.w * m.h, m]);
    for (const tr of S.tracks) { const b = boxAt(tr, t); if (!b) continue; const r = maskRect(b); if (inside(r)) hits.push([r.w * r.h, tr]); }
    hits.sort((a, b) => a[0] - b[0]);
    const i = hits.findIndex(h => h[1] === S.sel);
    S.sel = hits.length ? hits[(i + 1) % hits.length][1] : null;   // 겹친 곳은 누를 때마다 다음 것을 고른다
  }
  down = null; renderLists(); render();
});
view.addEventListener('pointercancel', () => { down = null; S.drag = null; render(); });

/* ---------- 재생 ---------- */
function tick(now, meta) {
  if (S.busy) return;
  render(meta ? meta.mediaTime : video.currentTime);
  if (!video.paused && !video.ended) nextFrame(tick);
}
$('play').onclick = () => { if (S.busy || !S.file) return; if (video.paused) video.play().catch(() => {}); else video.pause(); };
video.addEventListener('play', () => { $('play').textContent = '멈춤'; if (!S.busy) nextFrame(tick); });
video.addEventListener('pause', () => { $('play').textContent = '재생'; });
video.addEventListener('seeked', () => { if (!S.busy && video.paused) render(); });
$('seek').addEventListener('input', e => { if (S.busy) return; video.pause(); video.currentTime = +e.target.value; });

/* ---------- 내보내기 ---------- */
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
async function exportVideo() {
  if (S.busy === 'export') { S.cancel = true; video.pause(); return; }
  if (S.busy || !S.file) return;
  if (!window.MediaRecorder) { $('exportMsg').textContent = '이 브라우저는 영상 저장을 지원하지 않습니다. 크롬이나 엣지에서 열어 주세요.'; return; }
  const keep = $('audioMode').value === 'keep';
  let au = null;
  if (keep) { try { au = audioGraph(); } catch (e) { console.warn(e); } }
  video.pause(); S.busy = 'export'; S.cancel = false; refreshButtons();
  $('result').hidden = true;
  const res = $('outRes').value, k = res === 'src' ? 1 : Math.min(1, +res / Math.min(S.W, S.H));
  const ec = document.createElement('canvas');
  ec.width = Math.round(S.W * k / 2) * 2; ec.height = Math.round(S.H * k / 2) * 2;
  const ectx = ec.getContext('2d');
  const stream = ec.captureStream(30);
  if (au) { stream.addTrack(au.dest.stream.getAudioTracks()[0]); au.mon.gain.value = 0; } else video.muted = true;
  const mime = pickMime(!!au), chunks = [];
  const bar = $('exportBar'); bar.hidden = false; bar.value = 0;
  let blob = null;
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
      vctx.drawImage(ec, 0, 0, view.width, view.height);
      bar.value = t / S.dur; $('seek').value = t; $('clock').textContent = fmt1(t) + ' / ' + fmt1(S.dur);
      $('exportMsg').textContent = `만드는 중 ${Math.round(t / S.dur * 100)}% · 이 탭을 열어 두세요`;
      if (!video.ended && !S.cancel) nextFrame(draw);
    };
    nextFrame(draw);
    await video.play();
    await ended;
    await new Promise(r => setTimeout(r, 300));
    rec.stop(); await stopped;
    if (!S.cancel) blob = new Blob(chunks, { type: (rec.mimeType || mime).split(';')[0] });
  } catch (e) {
    console.error(e); $('exportMsg').textContent = '영상을 만들지 못했습니다. 해상도를 낮춰서 다시 해 보세요.';
  }
  stream.getTracks().forEach(t => t.kind === 'video' && t.stop());
  if (au) au.mon.gain.value = 1; video.muted = false;
  bar.hidden = true; S.busy = null; refreshButtons();
  if (blob && blob.size) {
    const ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
    if (S.result) URL.revokeObjectURL(S.result.url);
    S.result = { blob, ext, url: URL.createObjectURL(blob) };
    $('resultVideo').src = S.result.url; $('result').hidden = false; $('saveMsg').textContent = '';
    $('exportMsg').textContent = `완성: ${(blob.size / 1048576).toFixed(1)}MB (${ext}). 아래에서 확인하고 저장하세요.`;
  } else if (S.cancel) $('exportMsg').textContent = '중단했습니다.';
  await seekTo(0); render();
}
$('export').onclick = exportVideo;

/* ---------- 저장 ---------- */
let dlPromise = null;
function getDownloads() {
  if (!dlPromise && window.claude && window.claude.use) dlPromise = window.claude.use('downloads').catch(() => null);
  return Promise.race([dlPromise || Promise.resolve(null), new Promise(r => setTimeout(() => r(null), 5000))]);
}
getDownloads();
$('save').onclick = async () => {
  if (!S.result) return;
  const base = (S.file.name.replace(/\.[^.]+$/, '') || '영상').replace(/[^\p{L}\p{N} ._-]/gu, '_');
  const filename = `${base}_얼굴가림.${S.result.ext}`, msg = $('saveMsg');
  msg.textContent = '저장 창을 여는 중…';
  const dl = await getDownloads();
  if (dl) {
    try { await dl.save({ filename, data: S.result.blob }); msg.textContent = '저장했습니다.'; }
    catch (e) {
      const c = e && e.code;
      msg.textContent = c === 'declined' ? '저장을 취소했습니다.'
        : c === 'rate_limited' ? '잠시 뒤에 다시 눌러 주세요.'
        : c === 'host_unavailable' ? '이 앱에서는 저장할 수 없습니다. PC 브라우저에서 열어 주세요.'
        : '여기서는 저장할 수 없습니다. PC 브라우저에서 이 페이지를 열어 주세요.';
    }
  } else {
    try { const a = document.createElement('a'); a.href = S.result.url; a.download = filename; document.body.appendChild(a); a.click(); a.remove(); msg.textContent = '내려받기를 시작했습니다.'; }
    catch (e) { msg.textContent = '여기서는 저장할 수 없습니다. PC 브라우저에서 이 페이지를 열어 주세요.'; }
  }
};

/* ---------- 버튼 상태 ---------- */
function refreshButtons() {
  const has = !!S.file && !!S.W;
  $('analyze').disabled = !has || (S.busy && S.busy !== 'analyze');
  $('analyze').textContent = S.busy === 'analyze' ? '중단' : (S.tracks.length ? '다시 찾기' : '얼굴 찾기');
  $('export').disabled = !has || (S.busy && S.busy !== 'export');
  $('export').textContent = S.busy === 'export' ? '중단' : '가린 영상 만들기';
  $('maskAll').disabled = $('diag').disabled = !!S.busy || !S.tracks.length;
  for (const id of ['play', 'prevF', 'nextF', 'seek', 'another', 'precision', 'interval', 'finder', 'sens', 'follow', 'fpFilter', 'outRes', 'audioMode']) $(id).disabled = !!S.busy;
  refreshEditBar();
}
refreshButtons();
window.__faceTool = S; S.api = { detectRegion, seekTo, shapeTile, paintFrame, SHAPES }; // 점검용
})();
