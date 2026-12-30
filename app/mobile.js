/* 얼굴 가림 도우미 — 모바일 화면. 찾기·그리기·저장은 engine.js가 하고, 여기서는 손가락으로 누르는 화면만 다룬다 */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const video = $('src'), view = $('view'), vctx = view.getContext('2d');
const opt = { finder: 'head', precision: 'normal', interval: '0.2', sens: '3', follow: '1', fpFilter: 'normal', maskStyle: 'emoji', emojiPick: '😀', emojiMosaic: 'on', light: 'on',
  cells: '6', blurPower: '3', shape: 'rect', feather: '0', area: 'head', maskScale: '1.6', outRes: '1080', audioMode: 'keep' };
const E = FaceEngine(video, opt);
const { S, PICKS, fmt, fmt1, nextFrame, seekTo, modelReady, sceneOf, sceneSpan, boxAt, segments, blocks, startOf, endOf, blockAt, remember, flip, hitsAt } = E;
const make = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; if (tag === 'button') e.type = 'button'; return e; };

/* ---------- 분석이나 저장 중에 화면이 꺼지지 않게 ---------- */
let lock = null;
async function awake(on) { try { if (on) lock = await navigator.wakeLock.request('screen'); else if (lock) { const l = lock; lock = null; await l.release(); } } catch (e) { lock = null; } }
document.addEventListener('visibilitychange', () => { if (!document.hidden && (S.busy === 'analyze' || S.busy === 'export')) awake(true); });

/* ---------- 사진이나 영상 고르기 → 바로 얼굴 찾기 ---------- */
const startMsg = t => { $('startMsg').textContent = t; $('startMsg').hidden = !t; };
let ready = false;
modelReady.then(() => { ready = true; if (!E.hasPose()) startMsg('필요한 파일 하나를 불러오지 못했습니다. 이대로 쓰면 등을 돌린 사람을 놓칠 수 있으니, 인터넷 연결을 확인하고 새로고침해 주세요.'); }, e => { console.error(e); startMsg('얼굴 찾는 기능을 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요.'); });
$('pick').onclick = () => $('file').click();
$('another').onclick = () => { if (!S.busy) $('file').click(); };
$('file').onchange = e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f || S.busy) return;
  const kind = E.kindOf(f); if (!kind) return tellMsg('사진이나 영상 파일만 열 수 있습니다.');
  tellMsg(''); if (kind === 'photo') return loadPhoto(f);
  $('fileName').textContent = f.name; E.open(f);
};
function tellMsg(t) { if ($('work').hidden) startMsg(t); else if (t) { $('sumNote').textContent = t; $('sumNote').className = 'warn'; } }   // 작업 중이면 첫 화면 대신 결과 글 자리에 알린다
async function loadPhoto(f) {
  $('pick').disabled = $('another').disabled = true; if (!$('work').hidden) busy('사진을 여는 중'); else startMsg('사진을 여는 중');
  let why = ''; try { await E.openPhoto(f); } catch (e) { console.error(e); why = e.say || '이 사진은 열 수 없습니다.'; }
  $('pick').disabled = $('another').disabled = false; startMsg('');
  if (why) { if (!$('work').hidden) busy(null); return tellMsg(why); }
  $('fileName').textContent = f.name; showWork(1440);
  busy('얼굴을 찾고 있습니다', ready ? '' : '얼굴 찾는 기능을 불러오는 중 (처음 한 번만 오래 걸립니다)'); render(); analyze();
}
function showWork(max) {   // 사진이면 시간과 소리에 관한 조작을 숨기고 글을 바꾼다. 바꿀 글은 html의 data-photo에 있다
  const on = !!S.photo; document.body.classList.toggle('photo', on);
  for (const e of document.querySelectorAll('[data-photo]')) { if (e.dataset.video == null) e.dataset.video = e.textContent; e.textContent = on ? e.dataset.photo : e.dataset.video; }
  const k = Math.min(1, max / Math.max(S.W, S.H)); view.width = Math.round(S.W * k); view.height = Math.round(S.H * k);
  $('start').hidden = true; $('work').hidden = false; $('done').hidden = true; window.scrollTo(0, 0);
}
function bad() { $('work').hidden = true; $('start').hidden = false; S.file = null; startMsg('이 휴대폰에서 열 수 없는 영상입니다. 카메라 설정에서 고효율(HEVC) 영상을 끄고 찍은 영상으로 해 보세요.'); }
video.addEventListener('error', () => { if (S.file && !S.photo) bad(); });
video.addEventListener('loadedmetadata', async () => {
  if (!E.measure()) return bad();
  showWork(960);
  busy('얼굴을 찾고 있습니다', ready ? '영상을 여는 중' : '얼굴 찾는 기능을 불러오는 중 (처음 한 번만 오래 걸립니다)');
  const file = S.file; await seekTo(0); render(); await E.probeFps(render);
  if (S.file === file) analyze();
});
function busy(title, msg) { $('busyBox').hidden = !title; if (title) { $('busyTitle').textContent = title; $('busyMsg').textContent = msg || ''; $('busyBar').value = 0; } $('edit').hidden = $('foot').hidden = !!title; $('another').disabled = $('play').disabled = !!title; }

async function analyze() {
  if (S.busy || !S.file) return;
  opt.precision = S.photo ? { 0.4: 'fast', 0.2: 'normal', 0.1: 'fine' }[opt.interval] : 'normal';   // 사진은 시간 간격 대신 얼마나 잘게 나눠 볼지로 바꾼다
  busy('얼굴을 찾고 있습니다', '준비하고 있습니다'); awake(true); let r = null;
  try { r = await E.analyze({ frame: (t, n, N, draw) => { $('busyBar').value = n / N; if (draw) render(t); }, status: s => { $('busyMsg').textContent = s; } }); }
  catch (e) { console.error(e); }
  awake(false); busy(null); places = null; at = -1; $('nextMsg').hidden = true;
  const D = E.scanDoubts(); $('sumNote').className = D.length ? 'warn' : ''; $('redo').hidden = !!r && !r.stopped;
  $('sumNote').textContent = D.length ? D.join(' ') : S.photo ? [S.note, `얼굴을 찾는 데 ${Math.max(1, Math.round(r.seconds))}초 걸렸습니다. 뒤쪽의 작은 얼굴도 살펴보세요.`].filter(Boolean).join(' ') : `${fmt(S.dur)} 길이의 영상에서 얼굴을 찾는 데 ${fmt(r.seconds)} 걸렸습니다.`;
  const T = r && S.time, s1 = x => x.toFixed(1); $('timeMsg').hidden = !T;
  if (T) $('timeMsg').textContent = `지난번 걸린 시간: 영상 읽기 ${s1(T.read)}초${T.how === 'seek' ? '(느린 방식)' : ''} · 얼굴 찾기 ${s1(T.find)}초 · 나머지 ${s1(Math.max(0, T.all - T.read - T.find))}초`;
  await seekTo(0); refresh();
}
$('again').onclick = $('redo').onclick = () => { video.pause(); window.scrollTo(0, 0); analyze(); };
$('stop').onclick = () => { S.cancel = true; $('busyMsg').textContent = '멈추는 중'; video.pause(); };

/* ---------- 화면 그리기 ---------- */
function render(t) {
  if (!S.W) return; if (t == null) t = video.currentTime;
  E.paintFrame(vctx, view.width, t, Math.max(1.01, view.width / (view.clientWidth || view.width)));
  const m = S.sel; if (m && m.t0 != null && t >= m.t0 && t <= m.t1) {   // 직접 가림: 손가락으로 잡을 크기 조절 손잡이
    const k = view.width / S.W, r = 11 * view.width / (view.clientWidth || view.width); vctx.beginPath(); vctx.arc((m.x + m.w) * k, (m.y + m.h) * k, r, 0, 7); vctx.fillStyle = '#fff'; vctx.fill(); vctx.lineWidth = r / 4; vctx.strokeStyle = '#1f6b4f'; vctx.stroke();
  }
  $('clock').textContent = fmt1(t); drawStrip(t); refreshHere(t);
}
function drawStrip(t) {   // 초록은 가려진 구간, 주황은 보이는 구간. 고른 사람이 있으면 그 사람만 보여 준다
  const c = $('strip'), g = c.getContext('2d'), W = c.width, H = c.height, X = s => s / S.dur * W; g.clearRect(0, 0, W, H); if (!S.dur) return;
  const L = S.sel ? [S.sel] : S.tracks.filter(k => !k.weak || k.masked).concat(S.manual);
  for (const k of L) for (const q of blocks(k)) { const on = (k.t0 != null || k.masked) && q.on; g.fillStyle = on ? (S.sel ? '#4aa67f' : 'rgba(98,199,156,.4)') : (S.sel ? '#b98256' : 'rgba(240,160,100,.75)'); g.fillRect(X(q.a), 24, Math.max(4, X(q.b) - X(q.a)), H - 24); }
  g.fillStyle = '#ffd34d'; for (const [a, b] of S.overlaps) g.fillRect(X(a), 0, Math.max(8, X(b) - X(a)), 16);
  g.fillStyle = '#9db8ff'; for (const s of S.scenes) g.fillRect(X(s) - 3, 0, 6, H);
  g.fillStyle = '#fff'; g.fillRect(X(t) - 4, 0, 8, H);
  c.setAttribute('aria-valuemax', S.dur.toFixed(1)); c.setAttribute('aria-valuenow', t.toFixed(1)); c.setAttribute('aria-valuetext', fmt1(t));
}
{ let on = false; const s = $('strip'), go = e => { const r = s.getBoundingClientRect(); video.currentTime = Math.min(S.dur, Math.max(0, (e.clientX - r.left) / r.width * S.dur)); };
  s.addEventListener('pointerdown', e => { if (S.busy || !S.dur) return; on = true; video.pause(); s.setPointerCapture(e.pointerId); go(e); });
  s.addEventListener('pointermove', e => { if (on) go(e); });
  for (const v of ['pointerup', 'pointercancel']) s.addEventListener(v, () => { on = false; });
  s.addEventListener('keydown', e => { const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (!d || S.busy) return; e.preventDefault(); video.pause(); video.currentTime = Math.min(S.dur, Math.max(0, video.currentTime + d / (S.fps || 30))); }); }
function tick(now, meta) { if (S.busy) return; render(meta ? meta.mediaTime : video.currentTime); if (!video.paused && !video.ended) nextFrame(tick); }
$('play').onclick = () => { if (S.busy) return; if (video.paused) { video.muted = false; video.play().catch(() => {}); } else video.pause(); };
video.addEventListener('play', () => { if (!S.busy) { $('play').textContent = '멈춤'; nextFrame(tick); } });
video.addEventListener('pause', () => { $('play').textContent = '재생'; });
video.addEventListener('seeked', () => { if (!S.busy && video.paused) render(); });

/* ---------- 찾은 사람 ---------- */
const people = w => S.tracks.filter(t => !!t.weak === w).sort((a, b) => a.pts[0].t - b.pts[0].t);
const covered = k => k.t0 != null || k.masked;
const label = x => x.t0 != null ? `직접 ${S.manual.indexOf(x) + 1}` : `${x.weak ? '후보' : '사람'} ${people(!!x.weak).indexOf(x) + 1}`;
function faceBtn(k) {
  const part = covered(k) && blocks(k).some(q => !q.on), b = make('button', 'face' + (covered(k) && !part ? '' : ' open')), c = make('canvas'); c.width = c.height = 88;
  const g = c.getContext('2d');
  if (k.thumb) g.drawImage(k.thumb, 0, 0); else { g.font = '44px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#1f6b4f'; g.fillText(k.emoji || '▦', 44, 48); }
  b.append(c, make('span', '', label(k)), make('i', '', !covered(k) ? '보임' : part ? '일부 보임' : k.emoji ? `가림 ${k.emoji}` : '가림'));
  b.setAttribute('aria-pressed', String(S.sel === k));
  b.onclick = async () => { if (S.busy) return; video.pause(); if (S.sel === k) S.sel = null; else { S.sel = k; const t = video.currentTime; if (k.t0 != null) { if (t < k.t0 || t > k.t1) await seekTo(k.t0 + 0.01); } else if (!boxAt(k, t)) await seekTo(k.bestT); } refresh(); };
  return b;
}
function refresh() {
  const P = people(false), W = people(true), open = P.filter(k => !k.masked).length, keep = [$('faces').scrollLeft, $('weaks').scrollLeft];
  S.overlaps = E.findOverlaps(); places = null;
  $('sum').textContent = P.length ? `${P.length}명을 찾았습니다${open ? `. ${open}명은 보입니다` : '. 모두 가렸습니다'}` : '찾은 얼굴이 없습니다';
  $('faces').replaceChildren(...P.concat(S.manual).map(faceBtn)); $('faces').hidden = !P.length && !S.manual.length;
  $('weaks').replaceChildren(...W.map(faceBtn)); $('weakBox').hidden = !W.length; $('weakSum').textContent = `걸러낸 후보 ${W.length}개`;
  $('faces').scrollLeft = keep[0]; $('weaks').scrollLeft = keep[1];
  const on = document.querySelector('.face[aria-pressed="true"]'); if (on) { const r = on.parentNode, x = on.offsetLeft - r.offsetLeft; if (x < r.scrollLeft || x + on.offsetWidth > r.scrollLeft + r.clientWidth) r.scrollLeft = x - 40; }
  $('undo').disabled = !S.undo.length; refreshSel(); refreshStyle(); refreshNext(); render();
}
function refreshSel() {
  const x = S.sel, man = x && x.t0 != null; $('selBox').hidden = !x; view.classList.toggle('move', !!man); if (!x) return;
  $('selWho').textContent = label(x); $('selSpan').textContent = man ? '손가락으로 옮기고 흰 점으로 크기를 바꾸세요' : S.photo ? '' : `${fmt1(startOf(x))} – ${fmt1(endOf(x))}`;
  $('selAll').textContent = man ? '삭제' : x.masked ? '이 사람 보이기' : '이 사람 가리기';
  $('selSpanSeg').hidden = !man || !!S.photo; if (man) { const all = x.t0 <= 0.01 && x.t1 >= S.dur - 0.01; $('spanAll').checked = all; $('spanNear').checked = !all; }
  $('selEmoji').hidden = opt.maskStyle !== 'emoji';
  $('selEmoji').replaceChildren(...[''].concat(PICKS).map(v => emoBtn(v, (x.emoji || '') === v, man ? '모자이크' : '기본', () => { if ((x.emoji || '') === v) return; remember(); if (v) x.emoji = v; else delete x.emoji; refresh(); }, $('selEmoji'))));
}
function refreshHere(t) {   // 재생 위치에 따라 바뀌는 단추 하나: 지금 나온 구간만 켜고 끈다
  const x = S.sel; if (!x || S.busy) return; const q = blockAt(x, t), many = segments(x).length > 1 || blocks(x).length > 1, b = $('selHere');
  b.hidden = !many; b.disabled = !q; b.textContent = !q ? '지금은 안 나옴' : covered(x) && q.on ? '이 구간만 보이기' : '이 구간만 가리기';
}
function emoBtn(v, on, base, act, row) { const b = make('button', 'emo' + (v ? '' : ' base'), v || base); b.setAttribute('aria-pressed', String(on)); b.onclick = () => { if (S.busy) return; const s = row.scrollLeft; act(); row.scrollLeft = s; }; return b; }
$('selClose').onclick = () => { S.sel = null; refresh(); };
$('selAll').onclick = () => { const x = S.sel; if (!x || S.busy) return; remember(); if (x.t0 != null) { S.manual.splice(S.manual.indexOf(x), 1); S.sel = null; } else { x.masked = !x.masked; if (x.masked) x.offs = []; } refresh(); };
$('selHere').onclick = () => { const x = S.sel, q = x && blockAt(x, video.currentTime); if (!q || S.busy) return; remember(); flip(x, q); refresh(); };
$('undo').onclick = () => { if (E.undo()) refresh(); };

/* ---------- 직접 가리기 ---------- */
const spanNear = t => { const [a, b] = sceneSpan(sceneOf(t)); return { t0: Math.max(a, t - 2), t1: Math.min(b, t + 2) }; };
$('add').onclick = () => {
  if (S.busy || !S.W) return; video.pause(); const s = Math.min(S.W, S.H) * 0.24, t = video.currentTime;
  remember(); const m = Object.assign({ x: (S.W - s) / 2, y: (S.H - s) / 2, w: s, h: s }, spanNear(t)); S.manual.push(m); S.sel = m; refresh();
};
for (const id of ['spanNear', 'spanAll']) $(id).onchange = e => { const m = S.sel; if (!m || m.t0 == null) return; remember(); Object.assign(m, e.target.value === 'all' ? { t0: 0, t1: S.dur } : spanNear(video.currentTime)); m.offs = []; m.cuts = []; refresh(); };
const toVideo = e => { const r = view.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * S.W, y: (e.clientY - r.top) / r.height * S.H, u: S.W / r.width }; };
let drag = null;
view.addEventListener('pointerdown', e => {
  if (S.busy) return; const p = toVideo(e), m = S.sel, t = video.currentTime; drag = { p, m: null, moved: false };
  if (!m || m.t0 == null || t < m.t0 || t > m.t1) return;
  const size = Math.hypot(p.x - m.x - m.w, p.y - m.y - m.h) < 30 * p.u, inside = p.x > m.x && p.x < m.x + m.w && p.y > m.y && p.y < m.y + m.h;
  if (size || inside) { drag.m = m; drag.size = size; drag.from = { x: m.x, y: m.y, w: m.w, h: m.h }; view.setPointerCapture(e.pointerId); }
});
view.addEventListener('pointermove', e => {
  if (!drag) return; const p = toVideo(e), dx = p.x - drag.p.x, dy = p.y - drag.p.y; if (!drag.moved && Math.hypot(dx, dy) < 8 * p.u) return;
  if (!drag.moved) { drag.moved = true; if (drag.m) remember(); } if (!drag.m) return;
  const f = drag.from, min = 24 * p.u;
  if (drag.size) Object.assign(drag.m, { w: Math.max(min, f.w + dx), h: Math.max(min, f.h + dy) }); else Object.assign(drag.m, { x: Math.min(S.W - f.w / 2, Math.max(-f.w / 2, f.x + dx)), y: Math.min(S.H - f.h / 2, Math.max(-f.h / 2, f.y + dy)) });
  render();
});
view.addEventListener('pointerup', e => {
  const d = drag; drag = null; if (!d || S.busy) return; if (d.moved) return d.m && refresh();
  video.pause(); const p = toVideo(e), t = video.currentTime; let hits = hitsAt(p, t);
  if (!hits.length) {   // 멀리 있는 작은 얼굴은 손가락으로 정확히 누르기 어려우니 가까운 것을 골라 준다
    let best = 28 * p.u; for (const k of S.tracks) { const b = boxAt(k, t); if (!b || (k.weak && !k.masked)) continue; const r = E.maskRect(b), d = Math.hypot(Math.max(r.x - p.x, 0, p.x - r.x - r.w), Math.max(r.y - p.y, 0, p.y - r.y - r.h)); if (d < best) { best = d; hits = [k]; } }
  }
  S.sel = hits.length ? hits[(hits.indexOf(S.sel) + 1) % hits.length] : null; refresh();   // 겹친 곳은 누를 때마다 다음 것을 고른다
});
view.addEventListener('pointercancel', () => { drag = null; });

/* ---------- 확인할 곳: 장면이 바뀐 곳과 가림이 겹친 곳 ---------- */
let places = null, at = -1;
function list() { return places || (places = S.scenes.map(t => [t + 0.5 / (S.fps || 30), '장면이 바뀐 곳입니다. 놓친 얼굴이 없는지 보세요.']).concat(S.overlaps.map(([a]) => [a, '가림이 겹친 곳입니다. 얼굴이 드러난 사람이 없는지 보세요.'])).sort((a, b) => a[0] - b[0])); }
function refreshNext() { const n = list().length; $('next').hidden = !n; $('next').textContent = `다음 확인할 곳 보기 (${n}곳)`; }
$('next').onclick = () => { const L = list(); if (S.busy || !L.length) return; video.pause(); at = (at + 1) % L.length; video.currentTime = Math.min(S.dur - 0.001, L[at][0]); $('nextMsg').hidden = false; $('nextMsg').textContent = `${at + 1}/${L.length} · ${L[at][1]}`; };

/* ---------- 가리는 방식과 설정 ---------- */
function refreshStyle() {
  const st = opt.maskStyle, b = +opt.blurPower, n = +opt.cells;
  $('baseEmoji').hidden = st !== 'emoji';
  $('baseEmoji').replaceChildren(...PICKS.concat('mix').map(v => { const e = emoBtn(v === 'mix' ? '' : v, opt.emojiPick === v, '모두 다르게', () => { opt.emojiPick = v; refresh(); }, $('baseEmoji')); return e; }));
  $('underOpt').hidden = st !== 'emoji'; $('cellOpt').hidden = st === 'blur' || (st === 'emoji' && opt.emojiMosaic === 'off'); $('blurOpt').hidden = st !== 'blur';
  $('scaleVal').textContent = `${Math.round(opt.maskScale * 100)}%`; $('scaleWarn').hidden = +opt.maskScale >= E.SAFE_SCALE; $('cellVal').textContent = `${n}칸`; $('blurVal').textContent = ['', '약하게', '조금 약하게', '보통', '강하게', '아주 강하게'][b];
  const bare = st === 'emoji' && opt.emojiMosaic === 'off', weak = bare || (st === 'mosaic' && n > 8) || (st === 'blur' && b < 3); $('weakMsg').hidden = !weak;
  $('weakMsg').textContent = bare ? '이모지 모양에 따라 얼굴 가장자리가 조금 보일 수 있습니다.' : st === 'blur' ? '이 정도 블러는 아는 사람이 알아볼 수 있습니다. 보통 이상으로 하세요.' : '칸이 잘아서 아는 사람이 알아볼 수 있습니다. 8칸 이하로 하세요.';
}
for (const id of ['maskScale', 'cells', 'blurPower']) $(id).addEventListener('input', e => { opt[id] = e.target.value; refreshStyle(); if (!S.busy) render(); });
for (const e of document.querySelectorAll('input[name=maskStyle],input[name=emojiMosaic],input[name=audioMode],input[name=outRes]')) e.onchange = () => { opt[e.name] = e.value; if (e.name === 'maskStyle' || e.name === 'emojiMosaic') refresh(); };
function setCare(v) { opt.interval = v; opt.light = v === '0.2' ? 'on' : 'off'; }   // 보통: 0.2초마다 보되 한 번 걸러 한 번은 가볍게
for (const e of document.querySelectorAll('input[name=care]')) e.onchange = () => setCare(e.value);

/* ---------- 새 영상 만들기 ---------- */
function ask(L) {   // 얼굴이 드러날 수 있으면 만들기 전에 꼭 물어본다. 창을 그냥 닫으면 만들지 않는다
  const d = $('ask'); $('askList').replaceChildren(...L.map(s => make('p', '', s))); d.returnValue = ''; d.showModal();
  return new Promise(res => d.addEventListener('close', () => res(d.returnValue === 'yes'), { once: true }));
}
$('askNo').onclick = () => $('ask').close(''); $('askYes').onclick = () => $('ask').close('yes');
$('make').onclick = async () => {
  if (S.busy || !S.file || $('ask').open) return; const L = E.saveDoubts(); if (L.length && !(await ask(L))) return;
  S.sel = null; awake(true); let r = null, msg = '';
  try {
    r = await E.exportVideo({ start: () => { busy(S.photo ? '가린 사진을 만들고 있습니다' : '가린 영상을 만들고 있습니다', '준비하고 있습니다'); window.scrollTo(0, 0); },
      frame: (t, c) => { vctx.drawImage(c, 0, 0, view.width, view.height); $('busyBar').value = t / S.dur; $('clock').textContent = fmt1(t); }, status: s => { $('busyMsg').textContent = s; } });
  } catch (e) { console.error(e); msg = S.photo ? e.say || '사진을 만들지 못했습니다. 크기를 줄인 사진으로 다시 해 보세요.' : e.unsupported ? '이 브라우저에서는 영상을 만들 수 없습니다. 크롬에서 열어 주세요.' : '영상을 만들지 못했습니다. 자세한 설정에서 화질을 720p로 바꿔 보세요.'; }
  awake(false); busy(null); await seekTo(0); refresh(); if (msg) { $('sumNote').textContent = msg; $('sumNote').className = 'warn'; }
  if (!r) return;
  $('doneWarn').textContent = L.join(' '); $('doneWarn').hidden = !L.length;
  const v = $('resultVideo'), p = $('resultPhoto'); v.hidden = !!S.photo; p.hidden = !S.photo; v.removeAttribute('src'); p.removeAttribute('src'); (S.photo ? p : v).src = r.url;
  $('doneInfo').textContent = `${(r.blob.size / 1048576).toFixed(1)}MB · ${S.photo ? `${S.W}×${S.H}` : `${fmt(r.seconds)} 걸렸습니다.`}`; $('saveMsg').textContent = ''; $('done').hidden = false; $('save').focus({ preventScroll: true });
};
$('back').onclick = () => { $('resultVideo').pause(); $('done').hidden = true; $('make').focus({ preventScroll: true }); };
$('save').onclick = async () => { if (!S.result) return; $('saveMsg').textContent = '저장하는 중'; $('saveMsg').textContent = await E.saveBlob(S.result.blob, E.outName()); };

/* 아티팩트가 새 버전으로 바뀔 때 고른 설정을 돌려준다(영상은 다시 골라야 한다) */
const hot = window.claude && window.claude.hot, KEYS = ['maskStyle', 'emojiPick', 'emojiMosaic', 'cells', 'blurPower', 'maskScale', 'outRes', 'audioMode', 'interval'];
if (hot && hot.snapshot) hot.snapshot(() => Object.fromEntries(KEYS.map(k => [k, opt[k]])));
if (hot && hot.ready) hot.ready(d => { for (const k of KEYS) if (d && typeof d[k] === 'string') { opt[k] = d[k]; if ($(k)) $(k).value = d[k]; const r = document.querySelector(`input[name="${k === 'interval' ? 'care' : k}"][value="${CSS.escape(d[k])}"]`); if (r) r.checked = true; } setCare(opt.interval); refreshStyle(); });
refreshStyle();
})();
