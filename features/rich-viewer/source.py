"""Read-only, pane-scoped Herdr transcript sources (Python 3.8+, stdlib).

The popup is not a pane. Bind once to its HERDR_ACTIVE_PANE_ID and socket,
never to a "most recent" file, directory or globally focused machine.
"""

from bisect import bisect_right, insort
from collections import OrderedDict
import json
import os
import re
import socket
import subprocess
import sys
from pathlib import Path

PAGE = 192 * 1024
MAX_LINE = 4 * 1024 * 1024
UUID = r'[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}'
NAMES = {"codex": "Codex", "claude": "Claude Code", "agy": "Antigravity CLI"}
CONTROL = re.compile('[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]')


def clean(s):
    return CONTROL.sub('', s.replace('\r\n', '\n'))


def agent_key(name):
    token = (name or '').lower().replace('-', '').replace(' ', '').replace('_', '')
    return {
        'claude': 'claude',
        'claudecode': 'claude',
        'codex': 'codex',
        'codexcli': 'codex',
        'openai': 'codex',
        'agy': 'agy',
        'antigravity': 'agy',
        'antigravitycli': 'agy',
    }.get(token)


def tool(name, data):
    if not isinstance(data, str):
        data = json.dumps(data, ensure_ascii=False)
    return 'tool', clean(str(name) + '\n' + data[:12000] + ('\n…' if len(data) > 12000 else ''))


def blocks(role, content):
    if isinstance(content, str):
        content = [{'type': 'text', 'text': content}]
    if not isinstance(content, list):
        return
    for part in content:
        if not isinstance(part, dict):
            continue
        kind = part.get('type')
        if kind in ('text', 'input_text', 'output_text'):
            value = part.get('text', '')
            if not isinstance(value, str) or not value.strip():
                continue
            if role == 'user' and value.lstrip().startswith(
                (
                    '# AGENTS.md instructions',
                    '<environment_context>',
                    '<permissions instructions>',
                    '<turn_aborted>',
                    '<subagent_notification>',
                    '<system-reminder>',
                    '<local-command-',
                )
            ):
                continue
            yield role, clean(value)
        elif kind in ('image', 'input_image', 'output_image'):
            src = part.get('source') or {}
            uri = part.get('image_url') or part.get('url')
            if isinstance(src, dict) and src.get('type') == 'base64':
                uri = 'data:%s;base64,%s' % (src.get('media_type'), src.get('data'))
            if isinstance(uri, str) and uri.startswith('data:image/'):
                yield 'image', uri
        elif kind in ('tool_use', 'server_tool_use'):
            yield tool(part.get('name', 'tool'), part.get('input'))
        elif kind == 'tool_result':
            yield tool('result', part.get('content', ''))


def decode(item, kind):
    """Use one canonical record per message. Ignore reasoning, plans and echo events."""
    if not isinstance(item, dict):
        return
    if kind == 'codex':
        # Async user-facing replies are delivered as a tool plus an event.
        # Only these have no matching response_item message in Codex 0.180.
        if item.get('type') == 'event_msg':
            event = item.get('payload') or {}
            msg = event.get('item') or {}
            if (event.get('type') == 'item_completed' and msg.get('type') == 'AgentMessage'
                    and msg.get('delivery') == 'async'):
                for part in msg.get('content') or []:
                    if isinstance(part, dict) and part.get('type') == 'Text':
                        yield from blocks('assistant', part.get('text'))
            return
        if item.get('type') != 'response_item':
            return
        data = item.get('payload') or {}
        typ = data.get('type')
        if typ == 'message' and data.get('role') in ('user', 'assistant'):
            yield from blocks(data['role'], data.get('content'))
        elif typ in ('function_call', 'custom_tool_call', 'web_search_call', 'local_shell_call'):
            yield tool(
                data.get('name', typ), data.get('arguments', data.get('input', data.get('action')))
            )
        elif typ in ('function_call_output', 'custom_tool_call_output'):
            result = data.get('output', '')
            if isinstance(result, list):
                for role, value in blocks('tool', result):
                    yield ('image', value) if role == 'image' else tool('result', value)
            else:
                yield tool('result', result)
        elif typ == 'image_generation_call' and isinstance(data.get('result'), str):
            yield 'image', 'data:image/png;base64,' + data['result']
    elif kind == 'claude':
        if item.get('isSidechain') or item.get('isMeta'):
            return
        msg = item.get('message')
        if isinstance(msg, dict) and msg.get('role') in ('user', 'assistant'):
            yield from blocks(msg['role'], msg.get('content'))


# Codex writes questions and answers more than once. Select a single stream
# before paging; a response can be many megabytes away from its completion.
_UI_LINE = re.compile(
    r'(?m)^[ \t]*(?:::browser-complete\{[^\n]*\}|</?image>|'
    r'\[Image #?\d+\]|<\|image(?:_\d+)?\|>)[ \t]*(?:\n|$)'
)


def visible_text(value):
    if not isinstance(value, str):
        return ''
    return _UI_LINE.sub('', clean(value)).strip('\n')


def conversation_parts(role, content):
    """Keep attachments of visible messages, never tool screenshots or tool outputs."""
    if isinstance(content, str):
        content = [{'type': 'text', 'text': content}]
    if not isinstance(content, list):
        return
    attached = role == 'user' and any(
        isinstance(p, dict) and p.get('type') in ('local_image', 'image', 'input_image')
        for p in content
    )
    for part in content:
        if not isinstance(part, dict):
            continue
        kind = part.get('type')
        if kind in ('text', 'Text', 'input_text', 'output_text'):
            value = visible_text(part.get('text'))
            if attached:
                value = re.sub(r'^(?:\[Image #\d+\]\s*)+', '', value)
            if role == 'user' and value.lstrip().startswith((
                '<command-name>', '<local-command-', '<system-reminder>',
                '<user_instructions>', '<skill>', '<collaboration_mode>',
            )):
                continue
            if value.strip():
                yield from blocks(role, value)
        elif kind == 'local_image' and role == 'user':
            path = part.get('path')
            if isinstance(path, str) and path and clean(path) == path and '\n' not in path:
                # The renderer validates scope relative to the pinned source.
                yield 'image', path
        elif kind in ('image', 'input_image', 'output_image'):
            yield from blocks(role, [part])


def final_rows(item, kind, protocol):
    """Decode only public questions and finished replies. No cross-page mutable turn state."""
    if not isinstance(item, dict):
        return
    if kind == 'claude':
        if item.get('isSidechain') or item.get('isMeta') or item.get('isApiErrorMessage'):
            return
        msg = item.get('message') or {}
        role, content = msg.get('role'), msg.get('content')
        if role not in ('user', 'assistant'):
            return
        if role == 'assistant' and msg.get('stop_reason') not in (None, 'end_turn', 'stop_sequence'):
            return
        if isinstance(content, list) and any(
            isinstance(p, dict) and p.get('type') in ('tool_use', 'server_tool_use', 'tool_result')
            for p in content
        ):
            return
        yield from conversation_parts(role, content)
        return
    payload = item.get('payload') or {}
    typ = payload.get('type')
    if item.get('type') == 'event_msg':
        msg = payload.get('item') or {}
        if typ == 'item_completed' and msg.get('type') == 'UserMessage':
            yield from conversation_parts('user', msg.get('content'))
        elif typ == 'user_message' and protocol == 'classic':
            yield from conversation_parts('user', payload.get('message'))
            for path in payload.get('local_images') or []:
                yield from conversation_parts('user', [{'type': 'local_image', 'path': path}])
            for uri in payload.get('images') or []:
                yield from conversation_parts('user', [{'type': 'image', 'url': uri}])
        elif typ == 'task_complete' and payload.get('delivery') != 'async':
            yield from conversation_parts('assistant', payload.get('last_agent_message'))
        return
    if item.get('type') != 'response_item' or typ != 'message' or payload.get('delivery') == 'async':
        return
    role = payload.get('role')
    if role == 'user' and protocol in ('legacy', 'mixed'):
        yield from conversation_parts(role, payload.get('content'))
    elif (role == 'assistant' and protocol == 'legacy'
          and payload.get('phase') in (None, 'final_answer')
          and payload.get('status') in (None, 'completed')):
        yield from conversation_parts(role, payload.get('content'))


class Base:
    activity = False
    cwd = None
    remote = False
    replace = False

    def __init__(self, machine, agent, title):
        self.machine, self.agent, self.title = (
            clean(s).split('\n')[0][:150] for s in (machine, agent, title)
        )

    def set_activity(self, enabled):
        # Screen-only sources cannot distinguish completed replies.
        return False

    def older(self):
        return []

    def close(self):
        pass


class PageMap:
    """Index loaded messages by logical number; retain only three decoded batches.

    Negative keys are previous pages, positive keys include live appends.
    File spans or remote page numbers are all that survive eviction.
    """

    def __init__(self, src):
        self.src = src
        self.clear()

    def clear(self):
        self.starts = []
        self.pages = {}
        self.hot = OrderedDict()
        self.size = 0

    def __len__(self):
        return self.size

    def _keep(self, first, batch):
        self.hot[first] = batch
        self.hot.move_to_end(first)
        while len(self.hot) > 3:
            self.hot.popitem(last=False)

    def update(self, entries):
        entries = iter(entries)
        first = next(entries, None)
        if first is None:
            return
        index, item = first
        batch = [item]
        batch.extend(value for _, value in entries)
        insort(self.starts, index)
        self.pages[index] = (len(batch), self.src.page_ref)
        self.size += len(batch)
        self._keep(index, batch)

    def __getitem__(self, index):
        i = bisect_right(self.starts, index) - 1
        if i < 0:
            raise KeyError(index)
        first = self.starts[i]
        size, ref = self.pages[first]
        if index - first >= size:
            raise KeyError(index)
        if first in self.hot:
            self.hot.move_to_end(first)
        else:
            try:
                rows = self.src.fetch_page(ref)
                if len(rows) != size:
                    raise ValueError('대화 기록이 변경되었습니다.')
            except (ValueError, OSError):
                rows = [('tool', '기록을 다시 읽지 못했습니다. 뷰어를 다시 열어 주세요.')] * size
            self._keep(first, rows)
        return self.hot[first][index - first]

    def values(self):
        for first in self.starts:
            for index in range(first, first + self.pages[first][0]):
                yield self[index]


class LogSource(Base):
    """Page over complete JSONL records. Open once so renames cannot retarget a viewer."""

    def __init__(self, path, kind='codex', machine='Local', title='', sid=None):
        super().__init__(machine, NAMES[kind], title)
        self.kind = kind
        self._title_fallback = not title or (sid and title in (sid[:8], NAMES[kind], kind))
        self.fp = open(path, 'rb')
        try:
            if sid:
                self._verify(sid)
            self.protocol = None
            self.reload_tail()
        except Exception:
            self.close()
            raise

    def cache(self):
        return PageMap(self)

    def set_activity(self, enabled):
        self.activity = bool(enabled)
        return self.reload_tail()

    def _detect_protocol(self, end):
        # Bounded samples only. Detect old response-only and paired event formats,
        # including sessions that are opened while a reply is still pending.
        self.fp.seek(0)
        sample = self.fp.read(min(256 * 1024, end))
        if end > len(sample):
            self.fp.seek(max(len(sample), end - 128 * 1024))
            sample += self.fp.read(128 * 1024)
        if re.search(rb'"type"\s*:\s*"UserMessage"', sample):
            return 'events'
        if re.search(rb'"type"\s*:\s*"user_message"', sample):
            return 'classic'
        if re.search(rb'"cli_version"\s*:\s*"0\.(?:1[89]\d|[2-9]\d\d)\.', sample):
            return 'events'
        if b'"task_complete"' in sample or b'"task_started"' in sample:
            return 'mixed'
        if b'"response_item"' in sample:
            return 'legacy'
        # A log may have only the header when the popup first opens.
        return None

    def reload_tail(self):
        self.hi = self.lo = self.page_ref = None
        self._skip = False
        return True

    def fetch_page(self, ref):
        start, end, skip = ref
        saved = self._skip
        try:
            self._skip = bool(skip)
            return self._read(start, end, forward=skip is not None)
        finally:
            self._skip = saved

    def _verify(self, sid):
        for _ in range(32):
            line = self.fp.readline(MAX_LINE + 1)
            if not line or len(line) > MAX_LINE:
                break
            row = json.loads(line)
            if self.kind == 'codex':
                meta = row.get('payload') or {}
                if row.get('type') == 'session_meta' and sid in (meta.get('id'), meta.get('session_id')):
                    self.cwd = meta.get('cwd')
                    return
                break
            if row.get('sessionId'):
                if row['sessionId'] == sid:
                    self.cwd = row.get('cwd')
                    return
                break
        raise ValueError('기록 내부의 세션 ID를 확인할 수 없습니다.')

    def _read(self, start, end, forward=False):
        self.fp.seek(start)
        out = []
        while self.fp.tell() < end:
            before = self.fp.tell()
            buf = self.fp.readline(min(MAX_LINE + 1, end - before))
            if not buf:
                break
            if len(buf) > MAX_LINE or (forward and self._skip):
                if forward:
                    self._skip = not buf.endswith(b'\n')
                elif not buf.endswith(b'\n'):
                    while self.fp.tell() < end and not self.fp.readline(
                        min(65536, end - self.fp.tell())
                    ).endswith(b'\n'):
                        pass
                if self.activity and len(buf) > MAX_LINE:
                    out.append(('tool', '4 MiB를 넘는 단일 레코드 생략'))
            elif not buf.endswith(b'\n'):
                # A writer may still be appending this line. Revisit on next tick.
                self.fp.seek(before)
                break
            else:
                try:
                    if self.activity:
                        out.extend(decode(json.loads(buf), self.kind))
                    elif (self.kind != 'codex' or self.protocol == 'legacy'
                          or b'"task_complete"' in buf or b'"UserMessage"' in buf
                          or (self.protocol == 'classic' and b'"user_message"' in buf)
                          or (self.protocol == 'mixed' and b'"message"' in buf)):
                        out.extend(final_rows(json.loads(buf), self.kind, self.protocol))
                except (ValueError, TypeError, AttributeError, RecursionError):
                    pass
            # Skip empty tool-only spans without introducing one poll of lag
            # per page. Still yield periodically during a large append.
            if forward and self.fp.tell() - start >= (PAGE if out else 8 << 20):
                break
        return out

    def poll(self):
        end = os.fstat(self.fp.fileno()).st_size
        if end and end != self.hi and self.kind == 'codex' and (self.protocol is None or self.hi == 0):
            self.protocol = self._detect_protocol(end)
        if self.hi is None:
            # Begin at the last complete line, even if an append is in flight.
            start = max(0, end - PAGE)
            self.fp.seek(start)
            last = self.fp.read(end - start).rfind(b'\n')
            if last < 0 and start:
                self.fp.seek(max(0, end - MAX_LINE))
                start = self.fp.tell()
                last = self.fp.read(end - start).rfind(b'\n')
            self.hi = self.lo = start + last + 1 if last >= 0 else 0
            out = self.older()
            if self.lo == 0 and self._title_fallback:
                self.title = next(
                    (t.strip().split('\n')[0][:100] for role, t in out if role == 'user' and t.strip()),
                    self.title,
                )
            return out
        if end < self.hi:
            raise ValueError('열린 세션의 기록이 변경되었습니다. 다시 열어 주세요.')
        if end == self.hi:
            return []
        start, skip = self.hi, self._skip
        out = self._read(start, end, True)
        self.hi = self.fp.tell()
        self.page_ref = (start, self.hi, skip)
        return out

    def older(self):
        while self.lo:
            end = self.lo
            start = max(0, end - PAGE)
            # Search backwards for an intact record boundary. Also handles a
            # large single record spanning a page, without retaining the file.
            empty = False
            while start:
                self.fp.seek(start - 1)
                chunk = self.fp.read(min(PAGE, end - start))
                p = chunk.find(b'\n')
                if p >= 0:
                    # The boundary probe already contains this whole page,
                    # except for its trailing newline. Skip tool-only spans
                    # without reading them twice or constructing JSON objects.
                    if (self.protocol == 'events' and not self.activity
                            and len(chunk) == end - start):
                        empty = b'"task_complete"' not in chunk and b'"UserMessage"' not in chunk
                    start += p
                    break
                start = max(0, start - PAGE)
            self.lo = start
            if empty:
                continue
            out = self._read(start, end)
            if out:
                self.page_ref = (start, end, None)
                return out
        return []

    def close(self):
        self.fp.close()


def unique(items):
    distinct = set(items)
    if len(distinct) != 1:
        raise ValueError('이 패널의 세션을 하나로 확정할 수 없습니다.')
    return distinct.pop()


def resolve(machine, kind, sid, title, explicit=None, codex_home=None):
    if not re.fullmatch(UUID, sid):
        raise ValueError('지원하지 않는 세션 ID입니다.')
    if kind == 'agy':
        return AgySource(machine, sid, title)
    if kind == 'codex':
        root = Path(codex_home or os.environ.get('CODEX_HOME') or Path.home() / '.codex') / 'sessions'
        pattern = '*/*/*/rollout-*-' + sid + '.jsonl'
    else:
        root = Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude') / 'projects'
        pattern = '*/' + sid + '.jsonl'
    path = Path(explicit) if explicit else unique(root.glob(pattern))
    path = path.resolve(strict=True)
    if root.resolve() not in path.parents or not path.name.endswith(sid + '.jsonl') or not path.is_file():
        raise ValueError('허용된 대화 기록 경로가 아닙니다.')
    src = LogSource(path, kind, machine, title or sid[:8], sid)
    if kind == 'codex':
        db = root.parent / 'state_5.sqlite'
        if db.is_file():
            try:
                row = query(db, 'SELECT substr(title,1,150) FROM threads WHERE id=?', (sid,))
                if row and row[0][0]:
                    src.title = clean(row[0][0]).split('\n')[0]
                    src._title_fallback = False
            except (ValueError, OSError):
                pass
    return src


def query(path, sql, params):
    import sqlite3

    # Never create or migrate a DB. For quiescent WAL-mode stores immutable
    # avoids sqlite creating -shm files. An active writer already owns the WAL.
    uri = path.resolve().as_uri() + '?mode=ro'
    if not all(Path(str(path) + suffix).exists() for suffix in ('-wal', '-shm')):
        uri += '&immutable=1'
    try:
        db = sqlite3.connect(uri, uri=True, timeout=0.05)
        try:
            db.execute('PRAGMA trusted_schema=OFF')
            return db.execute(sql, params).fetchall()
        finally:
            db.close()
    except sqlite3.Error as ex:
        raise ValueError('대화 색인을 읽을 수 없습니다.') from ex


def indexed_steps(text, offsets, default, role):
    """Handle FTS chunks with UTF-8 byte offsets; retain role on older schemas."""
    if not text:
        return []
    body = text.encode('utf-8')
    try:
        pairs = json.loads(offsets)
        if isinstance(pairs, dict):
            pairs = pairs.items()
        pairs = [(int(i), int(n)) for i, n in pairs]
        if not pairs or pairs[0][1] != 0 or any(n < 0 or n >= len(body) for _, n in pairs):
            raise ValueError()
        out = []
        for (index, start), (_, end) in zip(pairs, pairs[1:] + [(0, len(body))]):
            out.append((index, role, clean(body[start:end].decode().strip())))
        return out
    except (TypeError, ValueError, AttributeError):
        return [(default, role, clean(text))]


class AgySource(Base):
    """Read just the selected conversation's public search text, no private trajectory blobs."""

    replace = True

    def __init__(self, machine, sid, title):
        self.sid = sid
        self.path = Path.home() / '.gemini/antigravity-cli/conversation_summaries.db'
        rows = query(
            self.path, 'SELECT title FROM conversation_summaries WHERE conversation_id=?', (sid,)
        )
        if not rows:
            raise ValueError('Antigravity 대화 색인에 일치하는 ID가 없습니다.')
        super().__init__(machine, NAMES['agy'], (rows[0][0] or title or sid[:8])[:95] + ' · 색인')
        self.initial = self._latest()
        self.stamp = self._stamp()
        if not self.initial:
            raise ValueError('Antigravity 대화 색인이 아직 비어 있습니다.')

    def _latest(self):
        rows = query(
            self.path,
            '''
            SELECT chunk_first_step, user_step_byte_offsets, agent_step_byte_offsets,
                substr(user_body,1,64000), substr(agent_body,1,64000)
            FROM conversations_fts WHERE conversation_id=? AND chunk_index>=0
            ORDER BY chunk_index DESC LIMIT 8''',
            (self.sid,),
        )
        out = []
        for idx, u, a, question, answer in reversed(rows):
            parts = indexed_steps(question, u, idx, 'user') + indexed_steps(answer, a, idx, 'assistant')
            out.extend((role, value) for _, role, value in sorted(parts, key=lambda v: v[0]) if value)
        if self.activity:
            return out
        # Older Antigravity search indexes only distinguish authors. Keep the
        # last indexed agent step between two questions as the best available answer.
        visible = []
        for role, text in out:
            text = visible_text(text)
            if not text.strip():
                continue
            if role == 'assistant' and visible and visible[-1][0] == 'assistant':
                visible[-1] = (role, text)
            else:
                visible.append((role, text))
        return visible

    def set_activity(self, enabled):
        self.activity = bool(enabled)
        self.initial = self._latest()
        self.stamp = self._stamp()
        return True

    def _stamp(self):
        try:
            wal_stamp = Path(str(self.path) + '-wal').stat().st_mtime_ns
        except FileNotFoundError:
            wal_stamp = None
        return self.path.stat().st_mtime_ns, wal_stamp

    def poll(self):
        if self.initial:
            out, self.initial = self.initial, None
            return out
        stamp = self._stamp()
        if stamp == self.stamp:
            return []
        out = self._latest()
        self.stamp = stamp
        return out


def herdr(pane, method, session=None):
    """Only these read methods are supported; always use an explicit target."""
    params = {'pane_id': pane}
    if method == 'read':
        params.update(source='visible', format='text', strip_ansi=True)
    args = {
        'get': ['get', pane],
        'process_info': ['process-info', '--pane', pane],
        'read': ['read', pane, '--source', 'visible', '--format', 'text'],
    }[method]
    endpoint = os.environ.get('HERDR_SOCKET_PATH')
    if endpoint and not session:
        request = {'id': 'rich-viewer', 'method': 'pane.' + method, 'params': params}
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(1.2)
            sock.connect(endpoint)
            sock.sendall(json.dumps(request).encode() + b'\n')
            with sock.makefile('rb') as inp:
                raw = inp.readline(2 * 1024 * 1024)
    else:
        local = Path.home() / '.local/bin/herdr'
        binary = os.environ.get('HERDR_BIN_PATH') or (str(local) if local.exists() else 'herdr')
        cmd = [binary] + (['--session', session] if session else []) + ['pane'] + args
        raw = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=3)
    result = json.loads(raw).get('result', {})
    selected = result.get('pane' if method == 'get' else method)
    if not isinstance(selected, dict) or selected.get('pane_id') != pane:
        raise ValueError('선택한 Herdr 패널을 확인할 수 없습니다.')
    return selected


def fg_id(info):
    pids = tuple(sorted(p['pid'] for p in info.get('foreground_processes', [])))
    group, tty = info.get('foreground_process_group_id'), info.get('tty')
    return (group, tty, pids) if group or tty else pids


class Snapshot(Base):
    """No transcript identity: expose just the verified pane's live visible text."""

    replace = True

    def __init__(self, machine, agent, pane, proc, session):
        super().__init__(machine, agent, '화면만 보기 · 세션 기록 미확인')
        self.pane = pane
        self.pids = fg_id(proc)
        self.session = session
        self.last = None

    def poll(self):
        state = herdr(self.pane['pane_id'], 'get', self.session)
        if any(state.get(k) != self.pane.get(k) for k in ('terminal_id', 'agent', 'agent_session')):
            raise ValueError('패널의 에이전트가 바뀌었습니다. 다시 열어 주세요.')
        if self.last == state.get('revision') and self.last is not None:
            return []
        text = herdr(self.pane['pane_id'], 'read', self.session)
        if self.pids and fg_id(herdr(self.pane['pane_id'], 'process_info', self.session)) != self.pids:
            raise ValueError('패널의 프로세스가 바뀌었습니다. 다시 열어 주세요.')
        self.last = text.get('revision')
        return [('assistant', clean(text['text']).strip() or '…')]


def path_id(value):
    found = re.search(r'(' + UUID + r')\.(?:jsonl|db)$', value)
    if not found:
        raise ValueError('기록 경로에 세션 ID가 없습니다.')
    return found[1]


def argv_identity(args):
    """Only explicit CLI resume commands. Ignore prompts, shell snippets and --last."""
    if not args:
        return None
    key = agent_key(Path(args[0]).name)
    if key not in NAMES:
        return None
    opts = {
        'codex': ('resume',),
        'claude': ('--resume', '-r', '--session-id'),
        'agy': ('--conversation', '-r', '--resume'),
    }[key]
    names = [arg.partition('=')[0] for arg in args[1:]]
    if sum(name in opts for name in names) != 1:
        return None
    if any(
        name in ('--', '--print', '-p', '--fork-session', 'fork', '--continue', '-c') for name in names
    ):
        return None
    for i, arg in enumerate(args[1:], 1):
        name, _, val = arg.partition('=')
        if name in opts:
            sid = val or (args[i + 1] if i + 1 < len(args) else '')
            if re.fullmatch(UUID, sid):
                return (key, sid)
            return None
        if not arg.startswith('-'):
            break
    return None


def open_files(pids):
    if sys.platform.startswith('linux'):
        for pid in pids:
            try:
                for fd in Path('/proc/%d/fd' % pid).iterdir():
                    try:
                        yield os.readlink(fd)
                    except OSError:
                        pass
            except OSError:
                continue
    elif pids and sys.platform == 'darwin':
        try:
            command = ['/usr/sbin/lsof', '-nP', '-p', ','.join(map(str, pids)), '-Fn']
            out = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1)
            for ln in out.stdout.decode(errors='replace').splitlines():
                if ln.startswith('n/'):
                    yield ln[1:]
        except (OSError, subprocess.TimeoutExpired):
            pass


def codex_group_clients(proc):
    """Some Herdr versions report the foreground node launcher alone on macOS."""
    if sys.platform != 'darwin':
        return []
    parents = {p['pid'] for p in proc.get('foreground_processes', [])
               if Path(p['name']).name in ('node', 'codex', 'codex.js')}
    group = proc.get('foreground_process_group_id')
    if not group and len(parents) == 1:
        group = next(iter(parents))
    if not isinstance(group, int) or group <= 0:
        return []
    try:
        data = subprocess.check_output(
            ['/usr/sbin/lsof', '-nP', '-a', '-g', str(group), '-c', 'codex', '-FpcgRn'],
            stderr=subprocess.DEVNULL, timeout=1,
        ).decode(errors='replace')
    except (OSError, subprocess.SubprocessError):
        return []
    clients = []
    tty = Path(proc.get('tty') or '').name
    for record in re.split(r'(?m)^p(?=\d+\n)', data):
        fields = record.splitlines()
        if not fields or 'ccodex' not in fields or 'g%d' % group not in fields:
            continue
        if parents and not any('R%d' % pid in fields for pid in parents):
            continue
        if any(re.fullmatch(r'n/dev/ttys\d+', f) and (not tty or Path(f).name == tty)
               for f in fields):
            clients.append(int(fields[0]))
    return clients


def active_session(proc, agent, tui_logs=None):
    """Prefer a direct session ID. Keep only this pane's TUI log descriptors."""
    pids, candidates = [], set()
    for p in proc.get('foreground_processes', []):
        argv = p.get('argv') or []
        key = agent_key(Path(argv[0]).name if argv else '') or agent_key(p.get('name'))
        if key and (not agent or key == agent):
            pid = int(p['pid'])
            pids.append(pid)
            if key == 'claude':
                info = (
                    Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude')
                    / 'sessions'
                    / ('%d.json' % pid)
                )
                if info.is_file():
                    try:
                        doc = json.loads(info.read_text())
                        if int(doc.get('pid', -1)) == pid:
                            candidates.add((key, doc['sessionId']))
                    except (ValueError, KeyError, OSError):
                        pass
            explicit = argv_identity(argv)
            if explicit:
                candidates.add(explicit)
    def descriptors():
        if pids:
            yield from open_files(pids)
        # A launcher's display name may itself be "codex". Retry using
        # its actual children if the process list contained no native client.
        if agent == 'codex' and not candidates and not tui_logs:
            children = [pid for pid in codex_group_clients(proc) if pid not in pids]
            if children:
                yield from open_files(children)

    for path in descriptors():
        if (agent == 'codex' and tui_logs is not None
                and re.search(r'/log/tui/' + UUID + r'\.\d+\.log$', path)):
            tui_logs.add(Path(path))
        for key, suffix in [('codex', '/thread-writer-locks/'), ('agy', '/antigravity-cli/presence/')]:
            if not agent or key == agent:
                match = re.search(suffix + '(' + UUID + r')\.lock$', path)
                if match:
                    candidates.add((key, match[1]))
    return unique(candidates) if candidates else None


def tui_answer(log):
    """Last complete streamed answer, with UTC completion time. Never log the text."""
    import datetime

    with log.open('rb') as fp:
        start = max(0, os.fstat(fp.fileno()).st_size - 256 * 1024)
        fp.seek(start)
        tail = fp.read(256 * 1024)
    # Skip a live, unfinished message. Stop decoding at the preceding
    # message boundary even for a very busy long-lived client.
    parts, when = [], None
    lines = tail.split(b'\n')
    for line in reversed(lines[1 if start else 0:-1]):
        fields = line.split(None, 2)
        if len(fields) != 3:
            continue
        timestamp, _, event = fields
        if event.startswith(b'ConsolidateAgentMessage:'):
            if when is not None:
                break
            if not timestamp.endswith(b'Z'):
                return None
            when = datetime.datetime.fromisoformat(timestamp[:-1].decode('ascii') + '+00:00')
        elif when is not None and event.startswith(b'push_delta: '):
            token = json.loads(event.partition(b': ')[2])
            if not isinstance(token, str):
                return None
            parts.append(token)
    else:
        if start:
            return None  # Never treat a fragment as an entire answer.
    text = ''.join(reversed(parts)).strip()
    return (text, int(when.timestamp() * 1000)) if text else None


def visible_answer_matches(screen, history, sid):
    """A resumed TUI can be silent. Require substantial visible text in addition
    to its per-thread reference marker. Ignore borders, prompts and short lines.
    """
    lines = [re.sub(r'\s+', '', s.lstrip(' \t›❯•')) for s in screen.splitlines()]
    lines = [s for s in lines if len(s) >= 32]
    if not lines:
        return False
    rows = query(history, """SELECT item_json FROM thread_items WHERE thread_id=?
        AND item_type IN ('agentMessage','userMessage') AND length(item_json)<262144
        ORDER BY rollout_ordinal DESC LIMIT 6""", (sid,))
    for raw, in rows:
        item = json.loads(raw)
        text = item.get('text') or ''.join(p.get('text', '') for p in item.get('content', [])
                                          if isinstance(p, dict) and p.get('type') == 'text')
        compact = re.sub(r'\s+', '', text)
        if any(line in compact for line in lines):
            return True
    return False


def codex_tui(logs, cwd, read_screen):
    """Codex daemon owns *all* rollouts. Match only the selected client's output.

    Do not follow daemon locks, rank by recency, or choose solely by directory,
    title, timestamps or the UUID of a log file (which is not a thread ID).
    """
    log = unique(logs)
    home = log.parents[2]
    configured = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex')
    if home != configured and not (home.parent == Path.home()
                                   and re.fullmatch(r'\.codex(?:[-_][\w.-]+)?', home.name)):
        return None
    if log.is_symlink() or home.resolve() not in log.resolve(strict=True).parents:
        return None
    state, history = home / 'state_5.sqlite', home / 'thread_history_1.sqlite'
    if not state.is_file() or not history.is_file() or not cwd:
        return None
    answer = tui_answer(log)
    birth = getattr(log.stat(), 'st_birthtime', None)
    if not answer and not birth:
        return None
    when = answer[1] if answer else int(birth * 1000)
    # Bound both the metadata lookup and the per-thread reverse index scan.
    entries = query(state, """SELECT id,rollout_path FROM threads
        WHERE archived=0 AND originator='codex-tui' AND source IN ('cli','vscode')
        AND cwd IN (?,?) AND created_at_ms <= ? AND (updated_at_ms >= ? OR ?)
        LIMIT 33""", (cwd, os.path.realpath(cwd), when + 2000, when - 2000, not answer))
    if not entries or len(entries) > 32:
        return None
    matches = set()
    screen = None
    for sid, path in entries:
        if not isinstance(sid, str) or not re.fullmatch(UUID, sid) or not path:
            continue
        if answer:
            rows = query(history, """SELECT item_json,completed_at_ms FROM thread_items
                WHERE thread_id=? AND item_type='agentMessage' AND length(item_json)<524288
                ORDER BY rollout_ordinal DESC LIMIT 4""", (sid,))
            if any(end and abs(end - when) <= 2000 and json.loads(raw).get('text', '').strip()
                   == answer[0] for raw, end in rows):
                matches.add((sid, path, home))
        else:
            marker = home / 'tui-thread-reference-capabilities' / sid
            if not marker.is_file() or abs(marker.stat().st_mtime - birth) > 1:
                continue
            if screen is None:
                screen = read_screen()
            if visible_answer_matches(screen, history, sid):
                matches.add((sid, path, home))
    return unique(matches) if matches else None


def direct_command(argv):
    """Return the exact host, program and args of simple ssh/docker exec launches."""
    if not argv:
        return
    name = Path(argv[0]).name
    if name == 'docker' and argv[1:2] == ['exec']:
        index = 2
        while index < len(argv) and argv[index] in ('-i', '-t', '-it', '-ti', '--tty', '--interactive'):
            index += 1
    elif name == 'ssh':
        index = 1
        while index < len(argv) and argv[index] in ('-t', '-tt', '-T'):
            index += 1
    else:
        return
    if len(argv) <= index + 1 or not re.fullmatch('[A-Za-z0-9_][A-Za-z0-9_@.-]*', argv[index]):
        return
    program = argv[index + 1 :]
    if name == 'ssh':
        if not all(re.fullmatch(r'[A-Za-z0-9_./= -]+', arg) for arg in program):
            return
        if len(program) == 1:
            program = program[0].split()
    who = argv_identity(program)
    if who:
        return name, argv[index], who


def profiles():
    command = [os.environ.get('HERDR_BIN_PATH') or 'herdr', 'machine', 'list', '--json']
    return [
        p
        for p in json.loads(subprocess.check_output(command, timeout=2, stderr=subprocess.DEVNULL))
        if p.get('enabled')
    ]


def _remote_attachment(src, ref):
    """Return a bounded file only from this session's remote working tree."""
    import base64
    import stat
    from urllib.parse import unquote

    if not isinstance(src.cwd, str) or not os.path.isabs(src.cwd) or not isinstance(ref, str):
        return []
    if len(ref) > 4096 or ref.startswith(('file://', 'sandbox://')) and not ref.startswith('file:///'):
        return []
    if ref.startswith('file:///'):
        ref = ref[7:]
    elif ref.startswith(('sandbox:/', 'file:/')):
        ref = ref.split(':', 1)[1]
    ref = unquote(ref)
    if clean(ref) != ref or any(c in ref for c in ':\n\t') or ref.startswith('//'):
        return []
    try:
        root = Path(src.cwd).resolve(strict=True)
        if root == Path('/') or not root.is_dir():
            return []
        path = (root / ref).resolve(strict=True)
        if any(part.startswith('.') for part in path.relative_to(root).parts):
            return []
        flags = os.O_RDONLY | os.O_NOFOLLOW
        directory = os.open('/', flags | os.O_DIRECTORY)
        try:
            for part in path.parts[1:-1]:
                child = os.open(part, flags | os.O_DIRECTORY, dir_fd=directory)
                os.close(directory)
                directory = child
            fd = os.open(path.name, flags | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
        with os.fdopen(fd, 'rb') as fp:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > 6 << 20:
                return []
            data = fp.read((6 << 20) + 1)
        if len(data) <= 6 << 20:
            return [path.name, base64.b64encode(data).decode('ascii')]
    except (OSError, ValueError, RuntimeError):
        pass
    return []


class Remote(Base):
    """A single pipe for this popup. EOF ends the worker. No files or daemon."""

    remote = True

    def __init__(self, transport, target, request, label):
        import shlex

        if not re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9.@_:-]*', target):
            raise ValueError('지원하지 않는 SSH 또는 Docker 대상입니다.')
        module = Path(__file__).read_text(encoding='utf8')
        program = ['python3', '-I', '-B', '-u', '-c', module + '\nserve()']
        if transport == 'docker':
            args = ['docker', 'exec', '-i', target] + program
        else:
            args = [
                'ssh',
                '-T',
                '-oBatchMode=yes',
                '-oConnectTimeout=4',
                '-oStrictHostKeyChecking=yes',
                '-oUpdateHostKeys=no',
                '-oForwardAgent=no',
                '-oPermitLocalCommand=no',
                '-oControlMaster=no',
                '-oControlPath=none',
                '-oClearAllForwardings=yes',
                '-oRemoteCommand=none',
                '--',
                target,
                shlex.join(program),
            ]
        self.child = subprocess.Popen(
            args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0
        )
        try:
            agent, title, self.replace, self.paged = self._rpc(request, 7)
            super().__init__(label, agent, title)
        except BaseException:
            self.close()
            raise

    def _rpc(self, packet, timeout=3):
        import select
        import time

        self.child.stdin.write((json.dumps(packet) + '\n').encode())
        end = time.monotonic() + timeout
        buf = bytearray()
        while len(buf) < 10 * 1024 * 1024:
            if not select.select([self.child.stdout], [], [], max(0, end - time.monotonic()))[0]:
                break
            data = self.child.stdout.read(65536)
            if not data:
                break
            buf.extend(data)
            if data.endswith(b'\n'):
                response = json.loads(buf)
                if isinstance(response, list):
                    return response
                break
        self.close()
        raise ValueError('원격 기록을 확인할 수 없습니다. 연결 및 Python 3 환경을 확인하세요.')

    def cache(self):
        return PageMap(self) if self.paged else {}

    def reload_tail(self):
        try:
            return self.paged and self._rpc("reload_tail") == [True]
        except (OSError, ValueError):
            return False

    def set_activity(self, enabled):
        if self._rpc(['activity', bool(enabled)]) == [True]:
            self.activity = bool(enabled)
            return True
        return False

    def read_attachment(self, ref):
        import base64
        data = self._rpc(['attachment', ref], timeout=7)
        if len(data) != 2 or not all(isinstance(n, str) for n in data):
            raise ValueError('원격 작업 폴더의 6 MiB 이하 파일만 열 수 있습니다')
        name, payload = data
        if Path(name).name != name or len(name) > 512 or clean(name) != name or '\n' in name:
            raise ValueError('원격 파일명 확인 실패')
        return name, base64.b64decode(payload, validate=True)

    @staticmethod
    def _safe(rows):
        return [
            (role, clean(text))
            for role, text in rows
            if role in ('assistant', 'user', 'tool', 'image') and isinstance(text, str)
        ]

    def fetch_page(self, ref):
        return self._safe(self._rpc(['page', ref]))

    def _load(self, method):
        rows = self._rpc(method)
        if self.paged:
            self.page_ref, rows = rows
        return self._safe(rows)

    def poll(self):
        return self._load('poll')

    def older(self):
        return self._load('older')

    def close(self):
        self.child.stdin.close()
        self.child.stdout.close()
        try:
            self.child.wait(timeout=0.35)
        except subprocess.TimeoutExpired:
            self.child.terminate()
            try:
                self.child.wait(timeout=0.3)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait()


def serve():
    request = json.loads(sys.stdin.buffer.readline(8192))
    if 'pane' in request:
        src = local(request['pane'], request['session'], allow_remote=False)
    else:
        src = resolve('', request['agent'], request['id'], '')
    try:
        paged = isinstance(src, LogSource)
        refs = []
        print(json.dumps([src.agent, src.title, src.replace, paged]), flush=True)
        for line in sys.stdin.buffer:
            method = json.loads(line)
            if isinstance(method, list) and len(method) == 2 and method[0] == 'activity':
                rows = [src.set_activity(method[1])]
                if rows[0]:
                    refs.clear()
            elif isinstance(method, list) and len(method) == 2 and method[0] == 'attachment':
                rows = _remote_attachment(src, method[1])
            elif paged and method == 'reload_tail':
                refs.clear()
                rows = [src.reload_tail()]
            elif paged and isinstance(method, list) and len(method) == 2 and method[0] == 'page':
                # Only previously returned pages can be requested.
                rows = src.fetch_page(refs[method[1]])
            else:
                rows = {'poll': src.poll, 'older': src.older}[method]()
                if paged:
                    if rows:
                        refs.append(src.page_ref)
                    rows = [len(refs) - 1, rows]
            print(json.dumps(rows, ensure_ascii=False), flush=True)
    finally:
        src.close()


def local(pane_id, session=None, allow_remote=True):
    pane = herdr(pane_id, 'get', session)
    if not session and pane_id == os.environ.get('HERDR_ACTIVE_PANE_ID'):
        for field, env in [
            ('tab_id', 'HERDR_ACTIVE_TAB_ID'),
            ('workspace_id', 'HERDR_ACTIVE_WORKSPACE_ID'),
        ]:
            if os.environ.get(env) and os.environ.get(env) != pane.get(field):
                raise ValueError('팝업의 패널 위치가 바뀌었습니다.')
    machine = socket.gethostname().split('.')[0]
    title = pane.get('title') or pane.get('terminal_title_stripped') or pane.get('label') or ''
    kind = agent_key(pane.get('agent') or pane.get('display_agent'))
    ref = pane.get('agent_session') or {}
    if ref and agent_key(ref.get('agent')) != kind and kind:
        raise ValueError('패널과 기록의 에이전트가 일치하지 않습니다.')
    proc = herdr(pane_id, 'process_info', session)
    argv = [p.get('argv') or [p['name']] for p in proc.get('foreground_processes', [])]
    wrappers = {Path(a[0]).name for a in argv if a} & {'ssh', 'docker', 'podman'}
    if wrappers:
        # A remote UUID must never be used to open an unrelated local log.
        options = [direct_command(a) for a in argv]
        known = [x for x in options if x]
        if allow_remote and len(known) == 1:
            transport, host, (key, sid) = known[0]
            if transport == 'docker' or any(p.get('target') == host for p in profiles()):
                try:
                    return Remote(transport, host, {'agent': key, 'id': sid}, host)
                except (ValueError, OSError, subprocess.SubprocessError):
                    pass
        return Snapshot(machine, NAMES.get(kind) or '/'.join(sorted(wrappers)), pane, proc, session)
    if not kind:
        keys = {agent_key(Path(a[0]).name) for a in argv if a} - {None}
        if len(keys) == 1:
            kind = keys.pop()
    if not kind:
        raise ValueError('선택한 패널에 활성 Codex, Claude Code 또는 Antigravity CLI가 없습니다.')
    explicit = codex_home = None
    cwd = (pane.get('foreground_cwd')
           or next((p['cwd'] for p in proc.get('foreground_processes', []) if p.get('cwd')), None)
           or pane.get('cwd'))
    if ref:
        if agent_key(ref.get('agent')) != kind:
            raise ValueError('활성 에이전트 확인 실패')
        if ref.get('kind') == 'path':
            explicit = ref['value']
            sid = path_id(explicit)
        else:
            sid = ref.get('value')
    else:
        logs = set()
        found = active_session(proc, kind, logs)
        sid = found[1] if found else None
        if not sid and logs:
            try:
                match = codex_tui(logs, cwd, lambda: herdr(pane_id, 'read', session)['text'])
                if match:
                    sid, explicit, codex_home = match
            except (ValueError, OSError, TypeError, AttributeError, RecursionError, subprocess.SubprocessError):
                # Incomplete, unavailable or ambiguous records must never pick another pane.
                pass
    if not sid:
        return Snapshot(machine, NAMES[kind], pane, proc, session)
    try:
        src = resolve(machine, kind, sid, title, explicit, codex_home)
    except (ValueError, OSError):
        return Snapshot(machine, NAMES[kind], pane, proc, session)
    # A slow filesystem lookup can overlap a new launch. Check identity again
    # before exposing any bytes. Never switch files after returning the handle.
    try:
        now = herdr(pane_id, 'get', session)
        if any(now.get(k) != pane.get(k) for k in ('terminal_id', 'agent', 'agent_session')):
            raise ValueError('대화 조회 도중 선택한 패널의 세션이 변경되었습니다.')
        if not ref and fg_id(proc) != fg_id(herdr(pane_id, 'process_info', session)):
            raise ValueError('대화 조회 도중 프로세스가 변경되었습니다.')
        src.cwd = cwd or src.cwd
        return src
    except BaseException:
        src.close()
        raise


def open_source(pane_id=None, machine=None):
    if machine and not pane_id:
        raise ValueError('원격 머신에는 명시적인 --pane ID가 필요합니다.')
    pane = pane_id or os.environ.get('HERDR_ACTIVE_PANE_ID') or os.environ.get('HERDR_PANE_ID')
    if not pane or not re.fullmatch('[A-Za-z0-9_-]+:[A-Za-z0-9_-]+', pane):
        raise ValueError('Herdr 팝업을 열거나 --pane ID를 지정하세요.')
    if machine:
        options = [p for p in profiles() if machine in (p['id'], p['label'])]
        if len(options) != 1:
            raise ValueError('활성화된 Herdr 머신을 하나로 확인할 수 없습니다.')
        profile = options[0]
        return Remote(
            'ssh', profile['target'], {'pane': pane, 'session': profile['session']}, profile['label']
        )
    return local(pane)
