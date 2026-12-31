"""Viewport-only MathJax, thumbnail and Kitty graphics transport. No file cache."""

import base64
import json
import math
import os
from pathlib import Path
import re
import select
import struct
import subprocess
import time

ROOT = Path(__file__).resolve().parent
EXT = ['ams', 'boldsymbol', 'braket', 'enclose', 'cancel', 'newcommand', 'mathtools']
MODULES = (
    ['startup', 'core', 'adaptors/liteDOM', 'input/tex-base']
    + ['input/tex/extensions/' + name for name in EXT]
    + ['output/svg', 'output/svg/fonts/tex']
)
MAX_IMAGE = 12 << 20
PNG = b'\x89PNG\r\n\x1a\n'


def engine():
    # Load exactly the locked distribution installed with this viewer. An
    # explicit operator override must also be absolute and complete.
    override = os.environ.get('HRV_MATHJAX')
    path = Path(override) if override else ROOT / 'node_modules/mathjax/es5'
    if not path.is_absolute():
        raise RuntimeError('HRV_MATHJAX에는 MathJax es5 폴더의 절대 경로가 필요합니다.')
    parts = [path / (name + '.js') for name in MODULES]
    if not all(p.is_file() for p in parts):
        raise RuntimeError('MathJax 3.2.2 필요 · Viewer 설치 또는 HRV_MATHJAX 경로 확인')
    worker = ROOT / 'hrv-render'
    cmd = [worker] if os.access(worker, os.X_OK) else ['node', ROOT / 'node-worker.cjs']
    return cmd + [ROOT / 'engine.js'] + parts


def multiline(tex, desired):
    """Wrap only at top-level binary operators, never edit the source used for copy."""
    if any(c in tex for c in (r'\begin', r'\end', r'\\', r'\left', r'\right', '&', '%', '#')):
        return
    depth = 0
    cuts = []
    for token in re.finditer(r'\\(?:[a-zA-Z]+|.)|[{}()[\]+=-]', tex):
        at = token.start()
        part = token[0]
        if part in ('{', '(', '['):
            depth += 1
        elif part in ('}', ')', ']'):
            depth -= 1
            if depth < 0:
                return
        elif not depth and part in ('+', '-', '=', r'\pm', r'\leq', r'\geq', r'\approx', r'\equiv'):
            previous = tex[:at].rstrip()
            if previous and previous[-1] not in '^_+=-,' and not previous.endswith(('\\', 'e', 'E')):
                cuts.append(at)
    if depth or not cuts:
        return
    lines = []
    last = 0
    n = min(desired, len(cuts) + 1, 10)
    for i in range(1, n):
        remaining = [k for k in cuts if k > last]
        if not remaining:
            break
        at = min(remaining, key=lambda k: abs(k - len(tex) * i / n))
        lines.append(tex[last:at].strip())
        last = at
    lines.append(tex[last:].strip())
    if any(not part for part in lines):
        return
    return r'\begin{aligned}&' + r'\\[4pt]&{}'.join(lines) + r'\end{aligned}'


class Renderer:
    def __init__(self):
        self.proc = None
        self.last = 0

    def close(self):
        if self.proc:
            p, self.proc = self.proc, None
            p.stdin.close()
            try:
                p.wait(0.12)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            finally:
                p.stdout.close()

    def svg(self, tex):
        if len(tex) > 12000 or re.search(
            r'\\(?:require|href|style|class|cssId|includegraphics|url|def|newcommand)\b', tex
        ):
            raise ValueError('지원하지 않는 수식')
        if not self.proc or self.proc.poll() is not None:
            self.close()
            self.proc = subprocess.Popen(
                engine(),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                cwd=ROOT,
            )
        self.last = time.monotonic()
        p = self.proc
        p.stdin.write(json.dumps(tex.strip()).encode() + b'\n')
        p.stdin.flush()
        if not select.select([p.stdout], [], [], 3)[0]:
            self.close()
            raise ValueError('시간 초과')
        data = p.stdout.readline(4 << 20)
        if not data.startswith(b'<svg ') or not data.endswith(b'</svg>\n'):
            if not data.endswith(b'\n'):
                self.close()
            raise ValueError('수식 문법 확인')
        return data

    def formula(self, tex, cols, rows, cw, ch, zoom):
        svg = self.svg(tex)
        x, y, w, h = map(float, re.search(br'viewBox="([^"]+)"', svg).group(1).split())
        demand = (w + 200) * (0.96 * ch * zoom) / (1000 * cols * cw)
        if demand > 1.32 and rows >= 5:
            wrapped = multiline(tex, math.ceil(demand))
            if wrapped:
                try:
                    alternative = self.svg(wrapped)
                    a, b, u, v = map(
                        float, re.search(br'viewBox="([^"]+)"', alternative).group(1).split()
                    )
                    if min(cols * cw / (u + 200), rows * ch / (v + 200)) > min(
                        cols * cw / (w + 200), rows * ch / (h + 200)
                    ):
                        svg, x, y, w, h = alternative, a, b, u, v
                except (ValueError, AttributeError):
                    pass
        # Reserve real bearings and round the *canvas* to cells, never stretch glyphs.
        margin = 165 if b'<text' in svg else 100
        w += 2 * margin
        h += 2 * margin
        scale = min(0.96 * ch * zoom / 1000, cols * cw / w, rows * ch / h)
        if not scale > 0:
            raise ValueError('크기 확인')
        nc, nr = min(cols, math.ceil(w * scale / cw)), min(rows, math.ceil(h * scale / ch))
        W, H = nc * cw, nr * ch
        if W * H > 6_000_000:
            raise ValueError('수식 이미지가 너무 큽니다')
        factor = min(1.5, (6_000_000 / (W * H)) ** 0.5)
        size = (round(W * factor), round(H * factor))
        vw, vh = W / scale, H / scale
        x -= margin + (vw - w) / 2
        y -= margin + (vh - h) / 2
        head = f'<svg xmlns="http://www.w3.org/2000/svg" width="{size[0]}" height="{size[1]}" viewBox="{x} {y} {vw} {vh}">'
        svg = head.encode() + svg.split(b'>', 1)[1].replace(
            b'font-family="serif"', b'font-family="Apple SD Gothic Neo, Noto Sans CJK KR, sans-serif"'
        )
        data = b''
        if self.proc.args[0] == ROOT / 'hrv-render':
            self.proc.stdin.write(svg)
            self.proc.stdin.flush()
            n = int(self.proc.stdout.readline(16))
            if 0 < n < 24 << 20:
                data = self.proc.stdout.read(n)
        if not data:
            data = subprocess.run(
                ['rsvg-convert'], input=svg, capture_output=True, timeout=3, check=True
            ).stdout
        if not data.startswith(PNG):
            raise ValueError('PNG 변환 오류')
        return nc, nr, data

    def image(self, ref, cols, rows, cw, ch, zoom, cwd):
        if ref.startswith('data:image/') and ';base64,' in ref[:100]:
            if len(ref) > MAX_IMAGE * 4 // 3 + 128:
                raise ValueError('이미지 용량 초과')
            data = base64.b64decode(ref.split(',', 1)[1], validate=True)
        else:
            if not cwd or '://' in ref or not ref:
                raise ValueError('네트워크 이미지 또는 경로 확인 불가')
            base = Path(cwd).resolve()
            path = (base / ref).resolve()
            if (
                base == Path('/')
                or base not in path.parents
                or not path.is_file()
                or path.stat().st_size > MAX_IMAGE
            ):
                raise ValueError('작업 폴더 밖이거나 이미지 용량 초과')
            with path.open('rb') as f:
                data = f.read(MAX_IMAGE + 1)
        if len(data) > MAX_IMAGE or not data.startswith((PNG, b'\xff\xd8\xff', b'GIF8', b'RIFF')):
            raise ValueError('이미지 형식 확인')
        limit = min(2560, round(max(cols * cw, rows * ch) * 1.25))
        if (ROOT / 'hrv-image').is_file():
            data = subprocess.run(
                [ROOT / 'hrv-image', str(limit)], input=data, capture_output=True, check=True, timeout=4
            ).stdout
        elif not data.startswith(PNG):
            from PIL import Image
            import io

            buf = io.BytesIO()
            with Image.open(io.BytesIO(data)) as im:
                if im.width * im.height > 32000000:
                    raise ValueError('이미지 크기 초과')
                im.thumbnail((limit, limit))
                im.save(buf, format='PNG')
            data = buf.getvalue()
        w, h = struct.unpack('>II', data[16:24])
        if not (0 < w <= 8192 and 0 < h <= 8192 and w * h <= 16000000 and len(data) <= MAX_IMAGE):
            raise ValueError('이미지 크기 초과')
        s = min(cols * cw / w, rows * ch / h, zoom)
        return max(1, round(w * s / cw)), max(1, round(h * s / ch)), data


def place(i, w, h, data):
    enc = base64.b64encode(data).decode('ascii')
    params = f'a=T,q=2,f=100,i={i},p=1,c={w},r={h},C=1'
    for j in range(0, len(enc), 4096):
        yield f'\033_G{params},m={int(j+4096<len(enc))};{enc[j:j+4096]}\033\\'
        params = 'q=2'


def delete(i):
    return f'\033_Ga=d,d=I,i={i},q=2\033\\'


def reposition(i, w, h):
    return f'\033_Ga=p,i={i},p=1,c={w},r={h},C=1,q=2\033\\'


def unplace(i):
    return f'\033_Ga=d,d=i,i={i},q=2\033\\'
