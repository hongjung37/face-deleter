"""사진을 도구에 넣어 결과를 점검한다.

python tests/check_photo.py 사진.jpg [사진2.jpg ...] [--precision fast|normal|fine]    찾은 사람 수, 저장본의 크기와 숨은 정보, 가림이 불투명한지
python tests/check_photo.py 사진.jpg --formats                                         한 장을 여러 형식과 방향으로 바꿔 모두 열리는지
--mobile 을 붙이면 모바일 화면(갤럭시 A34 크기)으로 본다

필요한 것: pip install playwright pillow pillow-heif
결과는 tests/out/사진이름/ 에 남는다: preview.jpg(편집 표시가 있는 화면), 저장한 사진
사진과 결과에는 얼굴이 들어 있으니 공유하거나 저장소에 올리지 않는다.
"""
import argparse, asyncio, base64, functools, http.server, io, pathlib, random, sys, threading   # 포트를 0으로 맡기면 크롬이 막는 번호가 걸릴 때가 있다

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.stdout.reconfigure(encoding='utf-8')
ap = argparse.ArgumentParser()
ap.add_argument('photos', nargs='+'); ap.add_argument('--precision', default='normal'); ap.add_argument('--formats', action='store_true')
ap.add_argument('--mobile', action='store_true'); ap.add_argument('--out')
A = ap.parse_args()


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


# 단색으로 칠했을 때 가림 안쪽 화소가 모두 그 색인지 본다. 하나라도 다르면 원본이 비치는 것이다.
# 가림은 작게 그려 늘리므로 테두리가 크기의 1% 안쪽에서 살짝 번진다. 가림이 얼굴보다 1.6배 넘게 커서 얼굴에는 닿지 않는다
OPAQUE = """() => { const S = window.__faceTool, A = S.api, c = document.createElement('canvas'); c.width = S.W; c.height = S.H; const g = c.getContext('2d', { willReadFrequently: true });
  A.paintFrame(g, S.W, 0, false, 'solid'); let bad = 0, n = 0;
  for (const m of A.masksAt(0)) { const e = 1 + Math.ceil(m.r.w * 0.01), x = Math.max(0, Math.ceil(m.r.x) + e), y = Math.max(0, Math.ceil(m.r.y) + e), w = Math.min(S.W, Math.floor(m.r.x + m.r.w) - e) - x, h = Math.min(S.H, Math.floor(m.r.y + m.r.h) - e) - y; if (w < 1 || h < 1) continue;
    const d = g.getImageData(x, y, w, h).data; for (let i = 0; i < d.length; i += 4) { n++; if (Math.abs(d[i] - 27) + Math.abs(d[i + 1] - 36) + Math.abs(d[i + 2] - 32) > 6) bad++; } }
  return [bad, n]; }"""
INFO = "(() => { const S = window.__faceTool, W = S.tracks.filter(t => t.weak); return { w: S.W, h: S.H, people: S.tracks.length - W.length, weak: W.map(t => t.reason), scan: S.scan }; })()"


def variants(path, tmp):   # (이름, 파일, 화면에 보여야 할 가로세로)
    from PIL import Image
    im = Image.open(path).convert('RGB'); im.thumbnail((1600, 1600)); w, h = im.size; out = []
    ex = Image.Exif(); ex[0x010F] = 'TestCamera'; ex[0x0112] = 6; gps = ex.get_ifd(0x8825); gps[1] = 'N'; gps[2] = (37.0, 30.0, 0.0); gps[3] = 'E'; gps[4] = (127.0, 0.0, 0.0)
    def add(name, size, image=im, **k): p = tmp / name; image.save(p, **k); out.append((name, p, size))
    add('plain.jpg', (w, h), quality=92); add('a.png', (w, h)); add('a.webp', (w, h), quality=90); add('a.avif', (w, h), quality=80); add('a.gif', (w, h)); add('a.bmp', (w, h))
    add('rotated-gps.jpg', (w, h), im.rotate(90, expand=True), quality=92, exif=ex)   # 휴대폰을 세워 찍은 사진처럼, 옆으로 누운 화소에 돌리라는 표시가 붙은 것
    clear = im.convert('RGBA'); clear.putalpha(Image.linear_gradient('L').resize((w, h))); add('alpha.png', (w, h), clear)
    try:
        import pillow_heif; pillow_heif.register_heif_opener(); add('a.heic', (w, h), quality=85)
        ex2 = Image.Exif(); ex2[0x0112] = 6; side = im.rotate(90, expand=True); side.info['exif'] = ex2.tobytes(); add('rotated.heic', (w, h), side, quality=85)   # 휴대폰처럼 파일에 회전 정보(irot)가 들어간다
    except ImportError: print('HEIC는 건너뜀: pip install pillow-heif')
    (tmp / 'broken.jpg').write_bytes(b'\xff\xd8\xff\xe0 not a photo'); out.append(('broken.jpg', tmp / 'broken.jpg', None))
    return out


async def one(pg, path, out):
    from PIL import Image
    mob = A.mobile; await pg.set_input_files('#file', str(path)); note = '#startMsg' if mob else '#analyzeMsg'
    await pg.wait_for_function("window.__faceTool.busy !== 'open' && (window.__faceTool.photo || /없습니다|못했|않습니다/.test(document.querySelector('%s').textContent))" % note, timeout=60000)
    if not await pg.evaluate("!!window.__faceTool.photo && window.__faceTool.file.name === %r" % path.name): return {'error': await pg.inner_text('#sumNote' if mob and await pg.is_visible('#work') else note)}   # 모바일은 다른 파일이 열려 있으면 결과 글 자리에 알린다
    if not mob: await pg.select_option('#precision', A.precision); await pg.click('#analyze')
    await pg.wait_for_function("window.__faceTool.busy === null && window.__faceTool.scan !== 'none'", timeout=180000)
    r = await pg.evaluate(INFO); r['bad'], r['n'] = await pg.evaluate(OPAQUE)
    (out / 'preview.jpg').write_bytes(base64.b64decode((await pg.evaluate("document.getElementById('view').toDataURL('image/jpeg', .85)")).split(',')[1]))
    await pg.click('#make' if mob else '#export'); await pg.wait_for_timeout(100)
    if await pg.evaluate("document.getElementById('ask').open"): r['asked'] = (await pg.inner_text('#askList')).strip(); await pg.click('#askYes')
    await pg.wait_for_function("window.__faceTool.busy === null && window.__faceTool.result", timeout=60000)
    async with pg.expect_download() as d: await pg.click('#save')
    f = await d.value; p = out / f.suggested_filename; await f.save_as(p); b = p.read_bytes(); im = Image.open(io.BytesIO(b))
    r.update(saved=p.name, size=im.size, format=im.format, mb=round(len(b) / 1048576, 2), icc=len(im.info.get('icc_profile', b'')), meta=[k for k in im.info if k not in ('icc_profile', 'jfif', 'jfif_version', 'jfif_unit', 'jfif_density', 'dpi', 'srgb', 'gamma')] + list(im.getexif()))
    if mob: await pg.click('#back')
    return r


async def main():
    from playwright.async_api import async_playwright
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', random.randint(20000, 40000)), functools.partial(Quiet, directory=str(ROOT / 'app'))); threading.Thread(target=srv.serve_forever, daemon=True).start()
    async with async_playwright() as p:
        b = await p.chromium.launch(headless=True, channel='chrome')
        pg = await b.new_page(**({'viewport': {'width': 385, 'height': 720}, 'device_scale_factor': 2.8, 'has_touch': True, 'is_mobile': True} if A.mobile else {'viewport': {'width': 1440, 'height': 1100}}))
        errors, outside = [], []; pg.on('pageerror', lambda e: errors.append(str(e)[:300]))
        pg.on('request', lambda q: outside.append(q.url[:90]) if q.url.startswith('http') and '127.0.0.1' not in q.url and 'fonts.g' not in q.url else None)
        await pg.goto(f"http://127.0.0.1:{srv.server_port}/{'mobile' if A.mobile else 'index'}.html"); fail = 0
        await pg.evaluate("faceapi && 0")
        if not A.mobile: await pg.wait_for_function("document.getElementById('modelPill').className !== 'pill'", timeout=120000)
        for src in map(lambda q: pathlib.Path(q).resolve(), A.photos):
            out = pathlib.Path(A.out) if A.out else ROOT / 'tests' / 'out' / src.stem; out.mkdir(parents=True, exist_ok=True)
            for name, path, want in variants(src, out) if A.formats else [(src.name, src, ())]:
                r = await one(pg, path, out)
                if 'error' in r: ok = want is None and '열 수 없습니다' in r['error']
                else: ok = want is not None and r['size'] == (r['w'], r['h']) and (not want or r['size'] == want) and not r['bad'] and not r['meta'] and r['scan'] == 'done'
                fail += not ok; print('통과' if ok else '실패', name, r, flush=True)
        if outside: fail += 1
        print('밖으로 나간 요청:', outside or '없음', '· 화면 오류:', errors or '없음', '· 실패', fail); await b.close(); sys.exit(1 if fail or errors else 0)

asyncio.run(main())
