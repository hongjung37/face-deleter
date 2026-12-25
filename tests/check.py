"""영상 하나를 도구에 돌려 결과를 점검한다.

python tests/check.py 영상.mp4 [--interval 0.2|frame] [--export] [--compare summary.json] [--fresh]

결과는 tests/out/영상이름/ 에 남는다: summary.json, frames.jpg(가려진 화면 모음), cache.json, out.*(--export)
영상과 결과에는 얼굴이 들어 있으니 공유하거나 저장소에 올리지 않는다.
"""
import argparse, asyncio, base64, functools, http.server, json, pathlib, threading

ROOT = pathlib.Path(__file__).resolve().parent.parent
ap = argparse.ArgumentParser()
ap.add_argument('video'); ap.add_argument('--interval', default='0.2'); ap.add_argument('--precision', default='normal')
ap.add_argument('--shots', type=int, default=24); ap.add_argument('--export', action='store_true'); ap.add_argument('--fresh', action='store_true')
ap.add_argument('--compare'); ap.add_argument('--cache'); ap.add_argument('--out'); ap.add_argument('--browser', help='크롬 실행 파일 경로(없으면 설치된 크롬)')
A = ap.parse_args()
VIDEO = pathlib.Path(A.video).resolve(); OUT = pathlib.Path(A.out) if A.out else ROOT / 'tests' / 'out' / VIDEO.stem
OUT.mkdir(parents=True, exist_ok=True); CACHE = pathlib.Path(A.cache) if A.cache else OUT / 'cache.json'


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


SUMMARY = """(() => { const S = window.__faceTool, r = x => x == null ? null : Math.round(x * 100) / 100; return {
  duration: r(S.dur), fps: r(S.fps), scenes: S.scenes.map(r), overlaps: S.overlaps.map(o => o.map(r)),
  people: S.tracks.filter(t => !t.weak).map(t => ({ id: t.id, scene: t.sc + 1, from: r(t.pts[0].t), to: r(t.pts.at(-1).t), points: t.pts.length, guessed: t.pts.filter(p => p.c).length })),
  filtered: S.tracks.filter(t => t.weak).map(t => ({ id: t.id, scene: t.sc + 1, from: r(t.pts[0].t), to: r(t.pts.at(-1).t), reason: t.reason })) } })()"""
SHEET = """async n => { const S = window.__faceTool, v = document.getElementById('src'), view = document.getElementById('view'), cols = 6, w = 400, h = Math.round(w * view.height / view.width), wait = ms => new Promise(r => setTimeout(r, ms));
  const f = 0.5 / (S.fps || 30), T = [...Array(n).keys()].map(i => S.dur * (i + 0.5) / n).concat(...S.scenes.map(c => [c - f, c + f])).sort((a, b) => a - b);   // 장면 전환 직전·직후는 꼭 넣는다
  const c = document.createElement('canvas'); c.width = cols * w; c.height = Math.ceil(T.length / cols) * h; const g = c.getContext('2d'); g.font = '18px sans-serif';
  for (let i = 0; i < T.length; i++) { v.currentTime = T[i]; await new Promise(r => v.addEventListener('seeked', r, { once: true })); await wait(120);
    const x = i % cols * w, y = Math.floor(i / cols) * h; g.drawImage(view, x, y, w, h); g.fillStyle = '#000'; g.fillRect(x, y, 62, 24); g.fillStyle = '#fff'; g.fillText(T[i].toFixed(2), x + 6, y + 18); }
  return c.toDataURL('image/jpeg', 0.85); }"""


async def main():
    from playwright.async_api import async_playwright
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(ROOT / 'app')))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    async with async_playwright() as p:
        opt = {'executable_path': A.browser} if A.browser else {'channel': 'chrome'}
        args = ['--autoplay-policy=no-user-gesture-required'] + (['--no-sandbox', '--enable-unsafe-swiftshader'] if A.browser else [])
        b = await p.chromium.launch(headless=True, args=args, **opt); pg = await b.new_page(viewport={'width': 1440, 'height': 1100}); errors = []
        pg.on('pageerror', lambda e: errors.append(str(e)[:400]))
        await pg.goto(f'http://127.0.0.1:{srv.server_port}/index.html')
        await pg.wait_for_function("document.getElementById('modelPill').className !== 'pill'", timeout=180000)
        print('모델:', await pg.inner_text('#modelPill'))
        await pg.set_input_files('#file', str(VIDEO))
        await pg.wait_for_function("!document.getElementById('analyze').disabled && window.__faceTool.fps > 0 && window.__faceTool.busy === null", timeout=60000)
        memo = json.loads(CACHE.read_text()) if CACHE.exists() and not A.fresh else {}
        await pg.evaluate('m => { window.__faceTool.memo = m }', memo)
        await pg.select_option('#interval', A.interval); await pg.select_option('#precision', A.precision); await pg.click('#analyze')
        while True:
            await pg.wait_for_timeout(2000); msg = await pg.inner_text('#analyzeMsg')
            if await pg.evaluate('window.__faceTool.busy === null'): break
            print('\r' + msg + '        ', end='', flush=True)
        print('\n' + msg); (OUT / 'cache.json').write_text(json.dumps(await pg.evaluate('window.__faceTool.memo')))
        s = await pg.evaluate(SUMMARY); (OUT / 'summary.json').write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding='utf-8')
        print(f"장면 {len(s['scenes']) + 1}개 {s['scenes']} · 사람 {len(s['people'])} · 걸러낸 후보 {len(s['filtered'])} · 겹친 구간 {len(s['overlaps'])}")
        if A.compare:
            old = json.loads(pathlib.Path(A.compare).read_text(encoding='utf-8')); same = True
            for k in ('scenes', 'people', 'filtered', 'overlaps'):
                if old[k] != s[k]: same = False; print(f'[달라짐] {k}: {len(old[k])} → {len(s[k])}')
            if same: print('이전 결과와 같음')
        (OUT / 'frames.jpg').write_bytes(base64.b64decode((await pg.evaluate(SHEET, A.shots)).split(',')[1])); print('화면 모음:', OUT / 'frames.jpg')
        if A.export:
            await pg.click('#export'); await pg.wait_for_function("window.__faceTool.busy === null && (!document.getElementById('result').hidden || /못했|않습니다/.test(document.getElementById('exportMsg').textContent))", timeout=int(s['duration'] * 6000 + 120000))
            print(await pg.inner_text('#exportMsg'))
            async with pg.expect_download() as d: await pg.click('#save')
            f = await d.value; path = OUT / f.suggested_filename; await f.save_as(path); print('저장한 영상:', path)
        print('오류:', errors or '없음'); await b.close()

asyncio.run(main())
