"""A small, terminal-only Markdown layout engine. All emitted SGR is ours."""

import re
import unicodedata as ud
from urllib.parse import unquote

RESET = '\x1b[0m'
FILE_EXTENSIONS = frozenset("""
png jpg jpeg gif webp bmp tif tiff heic heif avif svg pdf csv tsv md markdown mdx
txt text log py pyw pyx ipynb js jsx mjs cjs ts tsx json jsonl ndjson yaml yml
toml css scss html htm xml sql sh bash zsh fish ps1 c cc cpp cxx h hpp m mm swift
java kt kts go rs rb pl php r lua jl scala tex rst ini cfg conf diff patch gradle
vue svelte dockerfile makefile
""".split())


def _color(r, g, b, attr=''):
    return f'\x1b[0;{attr}38;2;{r};{g};{b}m'


BODY = _color(230, 230, 230)
SKY = _color(146, 216, 255)
MUTED = _color(153, 173, 186)
RULE = _color(82, 108, 120)
HEADING = _color(147, 236, 213, '1;')
EMPH = _color(255, 216, 143, '1;')
LINK = _color(147, 200, 255, '4;')
CODE = _color(188, 213, 249)
KEYWORD = _color(214, 170, 255, '1;')
STRING = _color(169, 225, 182)
NUMBER = _color(255, 192, 142)
FUNC = _color(129, 208, 255)

_sgr = re.compile(r'\x1b\[[0-9;:]*m')
_unsafe = re.compile('[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]')


def plain(text):
    """Strip terminal styling produced by layout()."""
    return _sgr.sub('', text) if '\x1b' in text else text


def _graphemes(text):
    """Yield clusters with terminal widths, including joined and flag emoji."""
    start = 0
    size = 0
    pair = False
    join = False
    for i, ch in enumerate(text):
        if ch == '\u200d':
            join = True
            continue
        if ch == '\ufe0f' or ch == '\u20e3':
            if size:
                size = 2
            continue
        if ('\U0001f3fb' <= ch <= '\U0001f3ff' or
                '\u1160' <= ch <= '\u11ff' or ud.category(ch) in ('Mn', 'Me', 'Cf')):
            continue
        flag = '\U0001f1e6' <= ch <= '\U0001f1ff'
        width = 2 if flag or ud.east_asian_width(ch) in ('W', 'F') else 1
        if join or (flag and pair):
            size = max(size, width)
            pair = join = False
        else:
            if size:
                yield text[start:i], size
                start = i
            pair = flag
            size = width
    if text:
        yield text[start:], size


def cells(text):
    text = plain(text)
    if text.isascii():
        return len(text)
    return sum(size for _, size in _graphemes(text))


def _wrap(spans, width, literal=False):
    """Fit colored runs into independent rows without splitting wide glyphs."""
    row = []
    used = 0
    spaces = 0
    current = None
    for style, segment in spans:
        for match in re.finditer(r' +|[^ ]+', segment):
            word = match[0]
            if word[0] == ' ' and not literal:
                spaces += len(word)
                continue
            length = cells(word)
            if used and used + spaces + length > width and not literal:
                yield ''.join(row) + RESET
                row, used, current, spaces = [], 0, None, 0
            if spaces:
                if used:
                    row.append(' ' * spaces)
                    used += spaces
                spaces = 0
            if used + length <= width:
                if current != style:
                    row.append(style)
                    current = style
                row.append(word)
                used += length
                continue
            if word.isascii():
                pos = 0
                while pos < length:
                    if used == width:
                        yield ''.join(row) + RESET
                        row, used, current = [], 0, None
                    if current != style:
                        row.append(style)
                        current = style
                    n = min(width - used, length - pos)
                    row.append(word[pos:pos + n])
                    used += n
                    pos += n
                continue
            for glyph, size in _graphemes(word):
                if size > width:
                    glyph, size = '·', 1
                if used + size > width:
                    yield ''.join(row) + RESET
                    row, used, current = [], 0, None
                if current != style:
                    row.append(style)
                    current = style
                row.append(glyph)
                used += size
    if row:
        yield ''.join(row) + RESET


_inline = re.compile(
    r'(?P<escape>\\[\\`*_$~|!\[\]])'
    r'|(?P<code>`{1,3})(?P<src>[^`]+)(?P=code)'
    r'|(?P<strong>\*\*|(?<!\w)__)(?=\S)(?P<bold>.+?)(?P=strong)'
    r'|(?<!\w)(?P<em>\*|_)(?=\S)(?P<italic>[^*_]+)(?P=em)(?!\w)'
    r'|~~(?P<strike>[^~]+)~~'
    r'|\[(?P<link>[^\[\]]+)\]\((?P<target>[^()]*(?:\([^()]*\)[^()]*)*)\)')


def _runs(text, base):
    pos = 0
    for match in _inline.finditer(text):
        if match.start() > pos:
            yield base, text[pos:match.start()]
        if match['escape']:
            yield base, match[0][1:]
        elif match['src']:
            yield CODE, match['src']
        elif match['bold']:
            yield EMPH, match['bold'].strip('`')
        elif match['italic']:
            yield base + '\x1b[3m', match['italic']
        elif match['strike']:
            yield base + '\x1b[9m', match['strike']
        else:
            yield LINK, match['link']
        pos = match.end()
    if pos < len(text):
        yield base, text[pos:]


_keyword = frozenset("""
as async await break case catch class const continue def default defer do else enum
except export extends false False finally fn for from func function guard if implements
import in interface is lambda let match mut new nil None null of package pass private
pub public raise return self static struct switch this throw throws true True try type
var void where while with yield and or not elif then fi done echo local set end
""".split())

_token = re.compile(
    r'(?P<string>"[^"\\]*(?:\\.[^"\\]*)*"|\'[^\'\\]*(?:\\.[^\'\\]*)*\'|`[^`]*`)'
    r'|(?P<comment>\#|//|--)'
    r'|(?P<number>\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))'
    r'|(?P<name>[a-zA-Z_$][\w$]*)')


def _syntax(text, lang):
    """Token-level highlighting without loading an external lexer collection."""
    if lang in ('text', 'plain', 'plaintext', 'log', 'txt'):
        yield BODY, text
        return
    if lang in ('py', 'python', 'sh', 'bash', 'shell', 'zsh', 'yaml', 'yml', 'toml', 'ruby', 'r'):
        comment = '#'
    elif lang in ('sql', 'lua', 'haskell'):
        comment = '--'
    else:
        comment = '//'
    pos = 0
    for match in _token.finditer(text):
        tok = match[0]
        if tok == comment or (not lang and tok == '#'):
            yield BODY, text[pos:match.start()]
            yield MUTED, text[match.start():]
            return
        if match['string']:
            style = STRING
        elif match['number']:
            style = NUMBER
        elif tok in _keyword:
            style = KEYWORD
        elif text.startswith('(', match.end()):
            style = FUNC
        else:
            continue
        if match.start() > pos:
            yield BODY, text[pos:match.start()]
        yield style, tok
        pos = match.end()
    yield BODY, text[pos:]


_pipe = re.compile(r'`[^`]+`|\\\||\|')
_numeric = re.compile(r'[+−-]?[$₩€£¥]?\d[\d.,]*(?:[eE][+−-]?\d+)?(?: *[%\w/µ°]+)?')


def _columns(line):
    line = line.strip()
    parts = []
    pos = 1 if line.startswith('|') else 0
    for match in _pipe.finditer(line, pos):
        if match[0] == '|':
            parts.append(line[pos:match.start()].strip())
            pos = match.end()
    if pos < len(line):
        parts.append(line[pos:].strip())
    return parts


def _table(rows, spec, width, base):
    count = len(spec)
    natural = [1] * count
    numeric = [False] * count
    for ri, line in enumerate(rows):
        for col, value in enumerate(line):
            txt = ''.join(t for _, t in _runs(value, base))
            natural[col] = max(natural[col], cells(txt))
            if ri and _numeric.fullmatch(txt):
                numeric[col] = True
    # Extremely narrow terminals use label/value pairs instead of truncating data.
    available = width - (count - 1) * 3
    if available < count * 4:
        for line in rows[1:] or [rows[0]]:
            for label, value in zip(rows[0], line):
                yield from _wrap(_runs(f'**{label}**  {value}', base), width)
            yield ''
        return
    widths = [0] * count
    for rank, col in enumerate(sorted(range(count), key=natural.__getitem__)):
        widths[col] = min(natural[col], available // (count - rank))
        available -= widths[col]
    sep = ' ' + RULE + '│' + RESET + ' '
    for ri, line in enumerate(rows):
        cols = [list(_wrap(_runs(value, base if ri else HEADING), w)) or ['']
                for value, w in zip(line, widths)]
        for sub in range(max(map(len, cols))):
            parts = []
            for i, col in enumerate(cols):
                value = col[sub] if sub < len(col) else ''
                pad = widths[i] - cells(value)
                mode = spec[i]
                if mode.startswith(':') and mode.endswith(':'):
                    left = pad // 2
                elif mode.endswith(':') or (numeric[i] and not mode.startswith(':')):
                    left = pad
                else:
                    left = 0
                parts.append(' ' * left + value + ' ' * (pad - left))
            yield sep.join(parts)
        if not ri:
            yield RULE + '─┼─'.join('─' * w for w in widths) + RESET


_fence = re.compile(r'^ *(?P<marker>`{3,}|~{3,}) *(?P<info>.*)$')
_heading = re.compile(r'^ {0,3}#{1,6} +(.+?)(?: +#+)?$')
_list = re.compile(r'^( *)([-+*]|[0-9]{1,8}[.)]|>+) +(.+)$')
_hr = re.compile(r' *(?:-{3,}|\*{3,}|_{3,}) *$')
_atom = re.compile(
    r'`{1,3}[^`\n]+`{1,3}|\\[\\$!]'
    r'|!\[[^\[\]\n]*\]\((?: *<(?P<angle>[^>\n]+)> *|(?P<path>[^()\n]*(?:\([^()\n]*\)[^()\n]*)*))\)'
    r'|(?P<op>\$\$|\$(?!\s)|\\\[|\\\(|'
    r'\\begin\{(?P<env>(?:(?:align(?:ed|at|edat)?|gather(?:ed)?|equation|multline|'
    r'[bpBvV]?matrix|array|cases|split|displaymath|smallmatrix)\*?))\})')
_end = {'$$': '$$', '$': '$', r'\[': r'\]', r'\(': r'\)'}


def _atoms(lines, index):
    """Consume one logical line. Only display delimiters can span blank lines."""
    line = lines[index]
    start = pos = 0
    failed = set()
    while (match := _atom.search(line, pos)):
        pos = match.end()
        if match['path'] or match['angle']:
            path = match['angle'] or re.sub(r' +".*"$', '', match['path'].strip())
            yield 'text', line[start:match.start()], index
            yield 'image', path, index
            start = pos
            continue
        op = match['op']
        if not op:
            continue
        close = _end.get(op) or r'\end{' + match['env'] + '}'
        if close in failed:
            continue
        j = index
        offset = pos
        stop = index + (1 if op == '$' else 512)
        while True:
            end = lines[j].find(close, offset)
            if end == -1:
                j += 1
                if j >= len(lines) or j >= stop or _fence.match(lines[j]):
                    failed.add(close)
                    break
                offset = 0
                continue
            if end and lines[j][end - 1] == '\\' and (end < 2 or lines[j][end - 2] != '\\'):
                offset = end + len(close)
                continue
            if op == '$' and (end == pos or lines[j][end - 1].isspace()
                              or '`' in line[pos:end] or line[end + 1:end + 2].isdigit()):
                break
            lo = match.start() if match['env'] else pos
            hi = end + len(close) if match['env'] else end
            if j == index:
                tex = line[lo:hi]
            else:
                tex = '\n'.join([line[lo:], *lines[index + 1:j], lines[j][:hi]])
            if not tex.strip():
                break
            yield 'text', line[start:match.start()], index
            yield 'math', tex, j
            index = j
            failed.clear()
            line = lines[j]
            start = pos = end + len(close)
            break
    yield 'text', line[start:], index


def _paragraph(text, width, base):
    text = text.rstrip()
    if not text:
        return
    title = _heading.match(text)
    listing = _list.match(text)
    if title:
        yield from _wrap(_runs(title[1], HEADING), width)
    elif listing:
        marker = listing[2]
        bullet = '•' if marker in ('+', '-', '*') else '│' if marker.startswith('>') else marker
        prefix = listing[1] + bullet + ' '
        if cells(prefix) + 3 > width:
            prefix = ''
        indent = cells(prefix)
        for i, line in enumerate(_wrap(_runs(listing[3], base), width - indent)):
            yield (HEADING + prefix if i == 0 and indent else ' ' * indent) + line
    elif _hr.fullmatch(text):
        yield RULE + '─' * min(44, width) + RESET
    else:
        yield from _wrap(_runs(text, base), width)


_file_hint = re.compile(r'(?:\.|%2[eE])(?:\w|%)|(?:Makefile|Dockerfile|README|LICENSE)\b')
_attachment_tag = re.compile(
    r'<(?P<tag>file|image)\b[^<>]*?\bpath="(?P<path>[^"<>\n]+)"[^<>]*>(?:</(?P=tag)>)?')
_file_token = re.compile(
    r'\[[^\[\]]*\]\((?P<link>[^()]*(?:\([^()]*\)[^()]*)*)\)'
    r'|' + _attachment_tag.pattern +
    r'|<(?P<angle>[^<>]+)>|`(?P<code>[^`]+)`'
    r'|"(?P<quoted>[^"]+)"'
    r'|(?P<bare>[^\s`"\'<>\[\](),;|]+)')
_location = re.compile(r'(?::\d+(?::\d+)?|#L?\d+(?:-L?\d+)?)$')
_particle = re.compile(r'(?:은|는|을|를|이|가|과|와|에서|으로|로|에|도|입니다)$')
_command = re.compile(r'(?:cat|head|tail|less|open|vim|rm|python3?|sh|bash|node) +|\S+ +(?:[.~]?/|--?)')


def _file_path(ref):
    path = unquote(ref)
    if path.startswith('file:///'):
        return path[7:]
    if path.startswith(('sandbox:/', 'file:/')):
        return path.split(':', 1)[1]
    return path.removeprefix('./')


def _file_links(text):
    """Find local references, consuming whole links so URL labels never become files."""
    for match in _file_token.finditer(text):
        if match['link'] is not None:
            ref = re.sub(r''' +(?:"[^"]*"|'[^']*')$''', '', match['link'].strip())
            if ref.startswith('<') and ref.endswith('>'):
                ref = ref[1:-1]
        elif match['bare']:
            ref = _particle.sub('', match['bare'].strip('*').rstrip('.!?。'))
        else:
            ref = match['path'] or match['angle'] or match['code'] or match['quoted']
            if match['code'] and _command.match(ref):
                continue  # Shell snippets like `cat ./data.csv` are not attachments.
        if not ref or len(ref) > 4096:
            continue
        ref = _location.sub('', ref)
        path = _file_path(ref)
        if (path.startswith('//') or any(c in path for c in ':?*|\\<>\t\n\r')
                or _unsafe.search(path)):
            continue
        name = path.rsplit('/', 1)[-1]
        stem, _, ext = name.rpartition('.')
        if not (stem and ext.lower() in FILE_EXTENSIONS):
            if name not in ('Makefile', 'Dockerfile', 'README', 'LICENSE') or match['bare']:
                continue
        kind, value = ('image', ref) if match['tag'] == 'image' else ('file', (name, ref))
        yield match, path, (kind, value)


def layout(role, text, width):
    """Return (kind, body) rows for a single message. No file or network I/O."""
    width = max(1, int(width))
    text = _unsafe.sub('', plain(text).replace('\r\n', '\n').replace('\r', '\n'))
    if role == 'image':
        return [('image', text.strip())]
    user = role == 'user'
    base = SKY if user else MUTED if role == 'tool' else BODY
    rows = []
    chat = role in ('user', 'assistant')
    files = set()
    images = set()

    def put(body, align=True):
        if user and body and align:
            body = ' ' * (width - cells(body)) + body
        rows.append(('line', body))

    def attachments(body):
        # Keep prose and tables intact. Replace attachment-only lines with their
        # clickable rows, without repeating the label or the full file path.
        found = []
        if not chat or not _file_hint.search(body):
            return found, False
        previous = 0
        only_files = True
        for match, key, item in _file_links(body):
            if body[previous:match.start()].strip(' *-,|·'):
                only_files = False
            previous = match.end()
            seen = images if item[0] == 'image' else files
            if key not in seen:
                seen.add(key)
                found.append(item)
        return found, previous and only_files and not body[previous:].strip(' *-,|·')

    lines = text.expandtabs(4).split('\n')
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            if rows and rows[-1] != ('line', ''):
                put('')
            i += 1
            continue
        fence = _fence.match(line)
        if fence:
            marker = fence['marker']
            info = fence['info'].strip().split()
            lang = info[0].lower() if info else ''
            end = i + 1
            while end < len(lines):
                tail = lines[end].strip()
                if tail.startswith(marker) and not tail.strip(marker[0]):
                    break
                end += 1
            if lang in ('math', 'tex', 'latex') and end > i + 1:
                tex = '\n'.join(lines[i + 1:end])
                for left, right in (('$$', '$$'), (r'\[', r'\]'), (r'\(', r'\)'), ('$', '$')):
                    if tex.startswith(left) and tex.endswith(right):
                        tex = tex[len(left):-len(right)]
                        break
                if tex.strip():
                    rows.append(('math', tex))
            else:
                if lang:
                    for label in _wrap([(MUTED, lang)], width):
                        put(label)
                for j in range(i + 1, end):
                    if not lines[j]:
                        put('')
                    for body in _wrap(_syntax(lines[j], lang), width, literal=True):
                        put(body, align=False)
            i = end + 1
            continue
        if '|' in line and i + 1 < len(lines) and '-' in lines[i + 1]:
            spec = _columns(lines[i + 1])
            header = _columns(line)
            if spec and len(header) == len(spec) and all(re.fullmatch(':?-+:?', c) for c in spec):
                table = [header]
                i += 2
                while i < len(lines) and '|' in lines[i]:
                    parts = _columns(lines[i])
                    if len(parts) > len(spec):
                        break
                    table.append(parts + [''] * (len(spec) - len(parts)))
                    i += 1
                for body in _table(table, spec, width, base):
                    put(body)
                for row in table:
                    for cell in row:
                        rows.extend(attachments(cell)[0])
                continue
        for kind, body, i in _atoms(lines, i):
            if kind == 'text':
                links, standalone = attachments(body)
                if not standalone:
                    if links and '<' in body:
                        body = _attachment_tag.sub('', body).strip()
                    for wrapped in _paragraph(body, width, base):
                        put(wrapped)
                rows.extend(links)
            else:
                if kind == 'image' and len(body) <= 4096:
                    images.add(_file_path(body))
                rows.append((kind, body))
        i += 1
    if files and images:
        rows = [(k, v) for k, v in rows if k != 'file' or _file_path(v[1]) not in images]
    if rows and rows[-1] == ('line', ''):
        rows.pop()
    return rows
