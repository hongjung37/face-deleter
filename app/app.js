/* 얼굴 가림 도우미 — PC 화면. 찾기·그리기·저장은 engine.js가 하고, 여기서는 버튼과 목록만 다룬다 */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const video = $('src'), view = $('view'), vctx = view.getContext('2d');
const O = {};   // 엔진이 읽는 설정. 화면의 선택값을 그대로 넘긴다
for (const id of ['finder', 'precision', 'interval', 'sens', 'follow', 'fpFilter', 'maskStyle', 'emojiPick', 'emojiMosaic', 'cells', 'blurPower', 'shape', 'feather', 'area', 'maskScale', 'outRes', 'audioMode'])
  Object.defineProperty(O, id, { get: () => $(id).value });
const E = FaceEngine(video, O);
const { S, PICKS, fmt, fmt1, nextFrame, seekTo, modelReady, sceneOf, sceneSpan, boxAt, segments, blocks, startOf, endOf, blockAt, paintFrame, findOverlaps, hitsAt, frameStart, remember, setBlock, flip, addCut, firstEmoji } = E;

function setPill(kind, text) { const p = $('modelPill'); p.className = 'pill ' + kind; p.textContent = text; }
modelReady.then(() => { E.hasPose() ? setPill('ok', '검출 모델 준비됨') : setPill('bad', '모델 하나를 불러오지 못했습니다. 등 돌린 사람을 놓칠 수 있으니 새로고침해 주세요'); refreshButtons(); },
  e => { console.error(e); setPill('bad', '검출 모델을 불러오지 못했습니다'); });

/* ---------- 사진이나 영상 불러오기 ---------- */
async function loadFile(f) {
  if (!f || S.busy) return;
  const msg = $('analyzeMsg'), kind = E.kindOf(f); msg.className = 'note';
  if (!kind) { msg.textContent = '사진이나 영상 파일만 열 수 있습니다.'; return; }
  if (kind === 'video') { $('result').hidden = true; E.open(f); return; }
  msg.textContent = '사진을 여는 중'; const wait = E.openPhoto(f); refreshButtons();
  try { await wait; } catch (e) { console.error(e); msg.textContent = e.say || '이 사진은 열 수 없습니다.'; msg.className = 'note warn'; refreshButtons(); return; }
  $('result').hidden = true; setKind(); fitView();
  $('fileMeta').textContent = `${S.W}×${S.H} · ${(S.file.size / 1048576).toFixed(1)}MB${S.note ? ' · ' + S.note : ''}`;
  renderLists(); refreshButtons(); render();
}
function setKind() {   // 사진이면 시간과 소리에 관한 조작을 숨기고 글을 바꾼다. 바꿀 글은 html의 data-photo에 있다
  const on = !!S.photo; document.body.classList.toggle('photo', on);
  for (const e of document.querySelectorAll('[data-photo]')) { if (e.dataset.video == null) e.dataset.video = e.textContent; e.textContent = on ? e.dataset.photo : e.dataset.video; }
}
function fitView() {
  const k = Math.min(1, 1280 / S.W);
  view.width = Math.round(S.W * k); view.height = Math.round(S.H * k);
  $('fileName').textContent = S.file.name; $('drop').hidden = true; $('player').hidden = false;
  $('exportMsg').className = $('analyzeMsg').className = 'note'; $('exportMsg').textContent = S.photo ? '원본 크기로 저장합니다.' : '만드는 동안 이 탭을 열어 두세요.';
  $('analyzeMsg').textContent = '준비됐습니다.';
}
video.addEventListener('loadedmetadata', async () => {
  if (!E.measure()) return videoError();
  setKind(); fitView();
  $('seek').max = S.dur; $('seek').value = 0;
  $('fileMeta').textContent = `${S.W}×${S.H} · ${fmt(S.dur)} · ${(S.file.size / 1048576).toFixed(1)}MB`;
  renderLists(); refreshButtons();
  await seekTo(0); render();
  await E.probeFps(() => { render(); refreshButtons(); });
  $('fileMeta').textContent += ` · ${Math.round(S.fps * 100) / 100}fps`;
});
function videoError() {
  if (S.photo) return; setKind();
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
  const bar = $('analyzeBar'), msg = $('analyzeMsg'); msg.className = 'note';
  try {
    const r = await E.analyze({
      start: () => { $('result').hidden = true; bar.hidden = false; refreshButtons(); renderLists(); },
      frame: (t, n, N, draw) => { bar.value = n / N; if (draw) { render(t); renderLists(); } },
      status: s => { msg.textContent = s; } });
    msg.textContent = (r.stopped ? '찾은 데까지: ' : '끝났습니다. ') + (S.scenes.length ? `장면 ${S.scenes.length + 1}개, ` : '') + `${r.kept}명` + (r.weak ? `, 걸러낸 후보 ${r.weak}개.` : '.');
  } catch (e) { console.error(e); msg.textContent = '다시 눌러 주세요.'; }
  const D = E.scanDoubts(); if (D.length) { msg.textContent = D.join(' ') + ' ' + msg.textContent; msg.className = 'note warn'; }
  bar.hidden = true; renderLists(); refreshButtons();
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
  if (S.photo) return '';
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
  weak.forEach((tr, i) => wl.appendChild(faceRow(tr, `후보 ${i + 1}`, `${S.scenes.length ? `장면 ${tr.sc + 1} · ` : ''}${S.photo ? '' : spanText(tr) + ' · '}${tr.reason}`)));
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
const undo = () => { if (E.undo()) { renderLists(); render(); } };
const later = (x, f) => { if (!x || S.busy) return; remember(); f(x); renderLists(); render(); };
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
  $('editTog').disabled = off; $('editTog').textContent = x && x.t0 != null ? '삭제' : x && !x.masked ? (S.photo ? '가리기' : '모든 구간 가리기') : S.photo ? '가림 끄기' : '모든 구간 끄기';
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
  $('diagMsg').textContent = await E.saveBlob(JSON.stringify(data, null, 1), '얼굴가림_진단기록.json');
};
function refreshStyle() {
  const st = $('maskStyle').value, mosaic = st === 'mosaic' || (st === 'emoji' && $('emojiMosaic').value === 'on'), n = +$('cells').value, b = +$('blurPower').value;
  $('emojiField').hidden = $('emojiMosaicField').hidden = st !== 'emoji';
  $('cellField').hidden = !mosaic; $('blurField').hidden = st !== 'blur';
  $('shapeField').hidden = $('featherField').hidden = st === 'emoji' && !mosaic; $('featherVal').textContent = `${$('feather').value}%`;
  $('cellVal').textContent = `${n}칸`; $('blurVal').textContent = ['', '약하게', '조금 약하게', '보통', '강하게', '아주 강하게'][b];
  const weak = (st === 'mosaic' && n > 8) || (st === 'blur' && b < 3);
  $('styleWarn').hidden = !weak; $('scaleVal').textContent = `${Math.round($('maskScale').value * 100)}%`; $('scaleWarn').hidden = +$('maskScale').value >= E.SAFE_SCALE;
  $('styleWarn').textContent = st === 'blur' ? '이 정도 블러는 아는 사람이 알아볼 수 있습니다. 공개할 것이면 보통 이상으로 하세요.' : '칸이 잘아서 아는 사람이 알아볼 수 있습니다. 공개할 것이면 8칸 이하로 하세요.';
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
    const m = Object.assign({}, S.drag, span === 'all' || S.photo ? { t0: 0, t1: S.dur } : { t0: Math.max(sceneSpan(sceneOf(t))[0], t - span / 2), t1: Math.min(sceneSpan(sceneOf(t))[1], t + span / 2) });
    if (m.w > 4 && m.h > 4) { remember(); S.manual.push(m); S.sel = m; }
    S.drag = null;
  } else {
    const hits = hitsAt(p, t);
    S.sel = hits.length ? hits[(hits.indexOf(S.sel) + 1) % hits.length] : null;   // 겹친 곳은 누를 때마다 다음 것을 고른다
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
function ask(L) {   // 얼굴이 드러날 수 있으면 만들기 전에 꼭 물어본다. 창을 그냥 닫으면 만들지 않는다
  const d = $('ask'); $('askList').replaceChildren(...L.map(s => { const p = document.createElement('p'); p.textContent = s; return p; })); d.returnValue = ''; d.showModal();
  return new Promise(res => d.addEventListener('close', () => res(d.returnValue === 'yes'), { once: true }));
}
$('askNo').onclick = () => $('ask').close(''); $('askYes').onclick = () => $('ask').close('yes');
async function exportVideo() {
  if (S.busy === 'export') { S.cancel = true; video.pause(); return; }
  if (S.busy || !S.file || $('ask').open) return;
  const L = E.saveDoubts(); if (L.length && !(await ask(L))) return;
  const bar = $('exportBar'), msg = $('exportMsg'); let r = null, bad = ''; msg.className = 'note';
  try {
    r = await E.exportVideo({
      start: () => { $('result').hidden = true; bar.hidden = false; bar.value = 0; refreshButtons(); },
      frame: (t, c) => { vctx.drawImage(c, 0, 0, view.width, view.height); bar.value = t / S.dur; $('seek').value = t; $('clock').textContent = fmt1(t) + ' / ' + fmt1(S.dur); },
      status: s => { msg.textContent = s; } });
  } catch (e) { console.error(e); bad = S.photo ? e.say || '사진을 만들지 못했습니다. 크기를 줄인 사진으로 다시 해 보세요.' : e.unsupported ? '이 브라우저는 영상 저장을 지원하지 않습니다. 크롬이나 엣지에서 열어 주세요.' : '영상을 만들지 못했습니다. 해상도를 낮춰서 다시 해 보세요.'; }
  bar.hidden = true; refreshButtons();
  if (r) {
    const v = $('resultVideo'), p = $('resultPhoto'); v.hidden = !!S.photo; p.hidden = !S.photo; v.removeAttribute('src'); p.removeAttribute('src'); (S.photo ? p : v).src = r.url; $('result').hidden = false; $('saveMsg').textContent = '';
    msg.textContent = `완성: ${(r.blob.size / 1048576).toFixed(1)}MB (${r.ext}). 아래에서 확인하고 저장하세요.` + (L.length ? ' 주의: ' + L.join(' ') : ''); if (L.length) msg.className = 'note warn';
  } else msg.textContent = bad || '중단했습니다.';
  await seekTo(0); render();
}
$('export').onclick = exportVideo;
$('save').onclick = async () => {
  if (!S.result) return;
  $('saveMsg').textContent = '저장 창을 여는 중…'; $('saveMsg').textContent = await E.saveBlob(S.result.blob, E.outName());
};

/* ---------- 버튼 상태 ---------- */
function refreshButtons() {
  const has = !!S.file && !!S.W;
  $('analyze').disabled = !has || (S.busy && S.busy !== 'analyze');
  $('analyze').textContent = S.busy === 'analyze' ? '중단' : (S.tracks.length ? '다시 찾기' : '얼굴 찾기');
  $('export').disabled = !has || (S.busy && S.busy !== 'export');
  $('export').textContent = S.busy === 'export' ? '중단' : S.photo ? '가린 사진 만들기' : '가린 영상 만들기';
  $('maskAll').disabled = $('diag').disabled = !!S.busy || !S.tracks.length;
  for (const id of ['play', 'prevF', 'nextF', 'seek', 'another', 'precision', 'interval', 'finder', 'sens', 'follow', 'fpFilter', 'outRes', 'audioMode']) $(id).disabled = !!S.busy;
  refreshEditBar();
}
refreshButtons();
})();
