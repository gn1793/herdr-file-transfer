"""Synthetic sessions only. Nothing addresses the user's panes or remote shell."""

import json
import os
from pathlib import Path
import sqlite3
import shlex
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

import source as s

SID = 'aaaaaaaa-1111-2222-3333-555555555555'
OTHER = 'bbbbbbbb-1111-2222-3333-555555555555'


def message(value, role='assistant'):
    return dict(
        type='response_item',
        payload=dict(type='message', role=role, content=[dict(type='input_text', text=value)]),
    )


def line(item):
    return (json.dumps(item) + '\n').encode()


def rollout(root, sid=SID, initial='내용'):
    path = root / '.codex/sessions/2024/01/01' / ('rollout-2024-' + sid + '.jsonl')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(line(dict(type='session_meta', payload=dict(id=sid))) + line(message(initial)))
    return path


class Sources(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(
            os.environ,
            {
                'HOME': tmp.name,
                'CODEX_HOME': str(self.root / '.codex'),
                'CLAUDE_CONFIG_DIR': str(self.root / '.claude'),
                'HERDR_ACTIVE_PANE_ID': 'w2:p3',
                'HERDR_ACTIVE_TAB_ID': 'w2:t1',
                'HERDR_ACTIVE_WORKSPACE_ID': 'w2',
                'HERDR_PANE_ID': 'w1:p2',
            },
        )
        env.start()
        self.addCleanup(env.stop)
        self.path = rollout(self.root)
        self.pane = dict(
            pane_id='w2:p3',
            workspace_id='w2',
            tab_id='w2:t1',
            terminal_id='T1',
            agent='codex',
            revision=7,
            cwd='/tmp',
            agent_session=dict(kind='id', agent='codex', value=SID),
        )
        self.foreground = [{'name': 'codex', 'argv': ['codex'], 'pid': 98765}]

    def fake(self, pane, method, session):
        self.assertEqual(pane, 'w2:p3')
        if method == 'get':
            return dict(self.pane)
        if method == 'process_info':
            return {'foreground_processes': self.foreground}
        return dict(text='실시간 화면', revision=7)

    def test_popup_binds_to_active_id_and_checks_session(self):
        rollout(self.root, OTHER, 'wrong session')
        with patch.object(s, 'herdr', self.fake):
            src = s.open_source()
            self.addCleanup(src.close)
            self.assertEqual(src.poll(), [('assistant', '내용')])
            self.assertEqual(src.cwd, '/tmp')
            self.pane['tab_id'] = 'w2:t2'
            with self.assertRaises(ValueError):
                s.open_source()

    def test_ambiguous_context_does_not_choose_newest(self):
        with patch.object(s, 'herdr', self.fake), patch.object(s, 'open_files', return_value=[]):
            self.pane['agent_session'] = None
            src = s.open_source()
            self.assertTrue(src.replace)
            self.assertEqual(src.poll(), [('assistant', '실시간 화면')])
            self.assertEqual(src.poll(), [])
            self.pane['agent'] = 'claude'
            with self.assertRaises(ValueError):
                src.poll()

    def test_open_file_lock(self):
        self.pane['agent_session'] = None
        with patch.object(s, 'herdr', self.fake), patch.object(
            s, 'open_files', return_value=['/tmp/thread-writer-locks/' + SID + '.lock']
        ):
            src = s.open_source()
            self.addCleanup(src.close)
            self.assertEqual(src.poll(), [('assistant', '내용')])

    def test_duplicate_lock_rejected(self):
        files = ['/tmp/thread-writer-locks/' + sid + '.lock' for sid in (SID, OTHER)]
        with patch.object(s, 'herdr', self.fake), patch.object(s, 'open_files', return_value=files):
            self.pane['agent_session'] = None
            with self.assertRaises(ValueError):
                s.open_source()

    def shared_codex(self):
        """Two daemon-owned sessions, both started in the same directory."""
        self.pane['agent_session'] = None
        home = self.root / '.codex'
        # The log's UUID intentionally names the *other* thread.
        self.log = home / 'log/tui' / (OTHER + '.1.log')
        self.log.parent.mkdir(parents=True)
        self.answer = '한글을 포함하는 충분히 긴 응답이 정확한 세션과 연결되는지 검사하는 중입니다.'
        self.log.write_text(
            '2024-01-01T00:00:00.000000Z DEBUG connected app-server\n'
            '2024-01-01T00:00:01.000000Z TRACE push_delta: "한글을 "\n'
            '2024-01-01T00:00:01.020000Z TRACE push_delta: '
            + json.dumps(self.answer[4:] + '\n')
            + '\n2024-01-01T00:00:01.100000Z DEBUG ConsolidateAgentMessage: replacing cells\n'
            '2024-01-01T00:00:02.000000Z TRACE push_delta: "still streaming"\n'
            '2024-01-01T00:00:02.000000Z TRACE push_delta: "partial'
        )
        self.when = 1704067201100
        other_path = rollout(self.root, OTHER, '다른 대화')
        self.db = sqlite3.connect(home / 'state_5.sqlite')
        self.history = sqlite3.connect(home / 'thread_history_1.sqlite')
        self.addCleanup(self.db.close)
        self.addCleanup(self.history.close)
        self.db.execute('CREATE TABLE threads(id, rollout_path, cwd, created_at_ms, updated_at_ms,'
                        ' source, originator, archived, title)')
        self.history.execute('CREATE TABLE thread_items(thread_id, item_json, item_type,'
                             ' completed_at_ms, rollout_ordinal)')
        for sid, path, text in [(SID, self.path, self.answer), (OTHER, other_path, '다른 대화')]:
            self.db.execute("INSERT INTO threads VALUES(?,?,?,?,?,'vscode','codex-tui',0,?)",
                            (sid, str(path), '/tmp', 1, self.when + (5 if sid == SID else 5000), sid))
            self.history.execute("INSERT INTO thread_items VALUES(?,?,'agentMessage',?,1)",
                                 (sid, json.dumps(dict(text=text)), self.when - 7))
        self.db.commit()
        self.history.commit()
        for obj in [patch.object(s, 'herdr', self.fake),
                    patch.object(s, 'open_files', return_value=[str(self.log)])]:
            obj.start()
            self.addCleanup(obj.stop)

    def test_shared_daemon_matches_the_selected_tui(self):
        self.shared_codex()
        self.assertEqual(s.tui_answer(self.log), (self.answer, self.when))
        src = s.open_source()
        self.addCleanup(src.close)
        self.assertIsInstance(src, s.LogSource)
        self.assertEqual(src.poll(), [('assistant', '내용')])
        self.assertEqual(src.title, SID)
        with self.path.open('ab') as f:
            f.write(line(message('continued')))
        self.assertEqual(src.poll(), [('assistant', 'continued')])

    def test_shared_daemon_ambiguous_and_stale_messages(self):
        self.shared_codex()
        self.history.execute('UPDATE thread_items SET item_json=?', (json.dumps({'text': self.answer}),))
        self.history.commit()
        self.assertIsInstance(s.open_source(), s.Snapshot)
        self.history.execute('UPDATE thread_items SET completed_at_ms=?', (self.when - 8000,))
        self.history.commit()
        self.assertIsInstance(s.open_source(), s.Snapshot)

    def test_shared_daemon_wrong_project_and_metadata(self):
        self.shared_codex()
        self.pane['foreground_cwd'] = '/another/project'
        self.assertIsInstance(s.open_source(), s.Snapshot)
        del self.pane['foreground_cwd']
        self.path.write_bytes(line(dict(type='session_meta', payload=dict(id=OTHER))))
        self.assertIsInstance(s.open_source(), s.Snapshot)

    def test_shared_daemon_malformed_log_or_missing_index(self):
        self.shared_codex()
        self.log.write_bytes(self.log.read_bytes().replace(b'push_delta: ', b'push_delta: {'))
        self.assertIsInstance(s.open_source(), s.Snapshot)
        self.log.write_bytes(b'')
        self.assertIsInstance(s.open_source(), s.Snapshot)
        self.history.close()
        index = self.root / '.codex/thread_history_1.sqlite'
        index.unlink()
        self.assertIsInstance(s.open_source(), s.Snapshot)
        self.assertFalse(index.exists())

    def test_tui_log_rotation_and_partial_records(self):
        self.shared_codex()
        sample = self.log.read_bytes()
        self.log.write_bytes(b'x' * 300000 + b'\n2023-12-31T23:59:59.000000Z DEBUG '
                             b'ConsolidateAgentMessage: previous\n' + sample)
        self.assertEqual(s.tui_answer(self.log), (self.answer, self.when))
        self.log.write_bytes(b'x' * 300000 + b'\n' + sample)
        self.assertIsNone(s.tui_answer(self.log))

    def test_silent_resume_requires_visible_evidence_and_capability(self):
        self.shared_codex()
        self.log.write_bytes(b'')
        if not hasattr(self.log.stat(), 'st_birthtime'):
            self.skipTest('needs filesystem birth time')
        home = self.root / '.codex'
        screen = lambda: '› ' + self.answer
        self.assertIsNone(s.codex_tui({self.log}, '/tmp', screen))
        marker = home / 'tui-thread-reference-capabilities' / SID
        marker.parent.mkdir()
        marker.touch()
        self.assertIsNone(s.codex_tui({self.log}, '/tmp', lambda: '짧은 문구'))
        self.assertEqual(s.codex_tui({self.log}, '/tmp', screen), (SID, str(self.path), home))

    def test_node_client_group_cross_checks_parent_and_tty(self):
        info = dict(tty='/dev/ttys007', foreground_process_group_id=120,
                    foreground_processes=[dict(pid=120, name='node')])
        data = (b'p122\ng120\nR120\nccodex\nn/dev/ttys007\n'
                b'p141\ng120\nR121\nccodex\nn/dev/ttys007\n'
                b'p161\ng120\nR120\nccodex\nn/dev/ttys009\n'
                b'p178\ng121\nR120\nccodex\nn/dev/ttys007\n')
        with patch.object(s.sys, 'platform', 'darwin'), patch.object(
            s.subprocess, 'check_output', return_value=data
        ):
            self.assertEqual(s.codex_group_clients(info), [122])

    def test_async_agent_reply_without_echo_or_private_records(self):
        item = dict(type='AgentMessage', delivery='async',
                    content=[dict(type='Text', text='전달한 답변')])
        row = dict(type='event_msg', payload=dict(type='item_completed', item=item))
        self.assertEqual(list(s.decode(row, 'codex')), [('assistant', '전달한 답변')])
        item['type'] = 'Reasoning'
        self.assertEqual(list(s.decode(row, 'codex')), [])
        item['type'] = 'AgentMessage'
        del item['delivery']
        self.assertEqual(list(s.decode(row, 'codex')), [])

    def make_event_log(self):
        marker = dict(
            type='UserMessage',
            content=[
                dict(type='text', text='실험 비교'),
                dict(type='local_image', path='assets/그림.png'),
                dict(type='image', url='data:image/png;base64,AQ=='),
                dict(type='text', text='<image>\n</image>'),
            ],
        )

        def event(typ, **fields):
            return dict(type='event_msg', payload=dict(type=typ, **fields))

        hidden = message('중간 보고')
        hidden['payload']['phase'] = 'commentary'
        result = message('최종 결과')
        result['payload']['phase'] = 'final_answer'
        self.path.write_bytes(
            b''.join(
                line(item)
                for item in [
                    dict(type='session_meta', payload=dict(id=SID, cli_version='0.180.0')),
                    event('task_started', turn_id='a'),
                    message('실험 비교', 'user'),
                    event('item_completed', item=marker),
                    hidden,
                    event(
                        'item_completed',
                        item=dict(
                            type='AgentMessage',
                            delivery='async',
                            content=[dict(type='Text', text='알림')],
                        ),
                    ),
                    dict(
                        type='response_item',
                        payload=dict(type='function_call', name='check', arguments='{}'),
                    ),
                    dict(
                        type='response_item',
                        payload=dict(
                            type='function_call_output',
                            output=[dict(type='input_image', image_url='data:image/png;base64,AA==')],
                        ),
                    ),
                    dict(type='response_item', payload=dict(type='image_generation_call', result='AAAA')),
                    message('::browser-complete{title="작업 완료"}'),
                    result,
                    event('task_complete', turn_id='a', last_agent_message='최종 결과'),
                ]
            )
        )
        return [
            ('user', '실험 비교'),
            ('image', 'assets/그림.png'),
            ('image', 'data:image/png;base64,AQ=='),
            ('assistant', '최종 결과'),
        ]

    def test_combined_clipboard_markers(self):
        parts = [dict(type='local_image', path='a.png'), dict(type='local_image', path='b.png'),
                 dict(type='text', text='[Image #1][Image #2] 비교해 줘')]
        self.assertEqual(list(s.conversation_parts('user', parts)),
                         [('image', 'a.png'), ('image', 'b.png'), ('user', '비교해 줘')])
        self.assertEqual(list(s.conversation_parts('user', parts[2:])),
                         [('user', '[Image #1][Image #2] 비교해 줘')])

    def test_final_only_and_all_activity(self):
        expected = self.make_event_log()
        src = s.LogSource(self.path)
        self.addCleanup(src.close)
        self.assertFalse(src.activity)
        self.assertEqual(src.poll(), expected)
        self.assertTrue(src.set_activity(True))
        self.assertTrue(src.activity)
        raw = src.poll()
        self.assertIn(('assistant', '중간 보고'), raw)
        self.assertIn(('assistant', '알림'), raw)
        self.assertIn(('image', 'data:image/png;base64,AA=='), raw)
        self.assertIn(('tool', 'check\n{}'), raw)
        self.assertTrue(src.set_activity(False))
        self.assertEqual(src.poll(), expected)
        self.assertEqual(src.poll(), [])

    def test_partial_turn_and_sparse_append(self):
        header = line(dict(type='session_meta', payload=dict(id=SID)))
        question = line(
            dict(
                type='event_msg',
                payload=dict(
                    type='item_completed',
                    item=dict(type='UserMessage', content=[dict(type='text', text='질문')]),
                ),
            )
        )
        done = line(
            dict(
                type='event_msg',
                payload=dict(
                    type='task_complete', last_agent_message='완료\n::browser-complete{title="종료"}'
                ),
            )
        )
        self.path.write_bytes(header)
        src = s.LogSource(self.path)
        self.addCleanup(src.close)
        self.assertEqual(src.poll(), [])
        with self.path.open('ab', buffering=0) as fp:
            fp.write(question + line(message('질문', 'user')) + line(message('진행')))
            self.assertEqual(src.poll(), [('user', '질문')])
            fp.write(line(message('진행' * 250)) * 500 + done[:-3])
            self.assertEqual(src.poll(), [])
            fp.write(done[-3:])
            self.assertEqual(src.poll(), [('assistant', '완료')])
            self.assertEqual(src.poll(), [])
            fp.write(
                question
                + line(message('진행'))
                + line(dict(type='event_msg', payload=dict(type='turn_aborted')))
            )
            self.assertEqual(src.poll(), [('user', '질문')])

    def test_final_only_sparse_page_eviction(self):
        self.path.write_bytes(
            line(dict(type='session_meta', payload=dict(id=SID, cli_version='0.180.0')))
        )
        hidden = line(message('x' * 65000)) * 6
        expected = []
        with self.path.open('ab') as fp:
            for n in range(6):
                fp.write(
                    line(
                        dict(
                            type='event_msg',
                            payload=dict(
                                type='item_completed',
                                item=dict(
                                    type='UserMessage', content=[dict(type='text', text='Q%d' % n)]
                                ),
                            ),
                        )
                    )
                )
                fp.write(hidden)
                fp.write(
                    line(
                        dict(
                            type='event_msg',
                            payload=dict(type='task_complete', last_agent_message='A%d' % n),
                        )
                    )
                )
                expected.extend([('user', 'Q%d' % n), ('assistant', 'A%d' % n)])
        src = s.LogSource(self.path)
        self.addCleanup(src.close)
        cache = src.cache()
        with patch.object(s.json, 'loads', wraps=json.loads) as loads:
            cache.update(enumerate(src.poll()))
            self.assertGreater(src.lo, 0)
            start = 0
            while True:
                batch = src.older()
                if not batch:
                    break
                start -= len(batch)
                cache.update(enumerate(batch, start))
            self.assertLessEqual(loads.call_count, len(expected) + 1)
        self.assertLessEqual(len(cache.hot), 3)
        self.assertEqual(list(cache.values()), expected)
        self.assertEqual(cache[start], expected[0])

    def test_legacy_and_mixed(self):
        progress = message('진행')
        progress['payload']['phase'] = 'commentary'
        final = message('end')
        final['payload']['phase'] = 'final_answer'
        raw = [message('question', 'user'), progress, final]
        classic = dict(type='event_msg', payload=dict(type='user_message', message='question'))
        done = dict(type='event_msg', payload=dict(type='task_complete', last_agent_message='end'))
        for items in (raw, raw + [done], raw + [classic, done]):
            self.path.write_bytes(b''.join(line(x) for x in items))
            src = s.LogSource(self.path)
            self.addCleanup(src.close)
            self.assertEqual(src.poll(), [('user', 'question'), ('assistant', 'end')])
            src.close()

    def test_claude_final_and_tool_inputs(self):
        self.path.write_bytes(
            b''.join(
                line(item)
                for item in [
                    dict(
                        message=dict(
                            role='user',
                            content=[
                                dict(type='text', text='문제'),
                                dict(
                                    type='image',
                                    source=dict(type='base64', media_type='image/png', data='AQ=='),
                                ),
                            ],
                        )
                    ),
                    dict(message=dict(role='assistant', stop_reason='tool_use', content='작업 중')),
                    dict(message=dict(role='user', content=[dict(type='tool_result', content='결과')])),
                    dict(message=dict(role='assistant', stop_reason='end_turn', content='완료')),
                ]
            )
        )
        src = s.LogSource(self.path, kind='claude')
        self.addCleanup(src.close)
        self.assertEqual(
            src.poll(), [('user', '문제'), ('image', 'data:image/png;base64,AQ=='), ('assistant', '완료')]
        )

    def test_remote_activity_toggle(self):
        expected = self.make_event_log()
        orig = s.subprocess.Popen

        def runner(cmd, **kwargs):
            return orig([sys.executable] + cmd[5:], **kwargs)

        with patch.object(s.subprocess, 'Popen', runner):
            src = s.Remote('docker', 'c', {'agent': 'codex', 'id': SID}, 'c')
            self.addCleanup(src.close)
            self.assertEqual(src.poll(), expected)
            self.assertTrue(src.set_activity(True))
            self.assertTrue(src.activity)
            self.assertIn(('assistant', '알림'), src.poll())
            self.assertTrue(src.set_activity(False))
            self.assertEqual(src.poll(), expected)

    def test_mismatch_rejected(self):
        self.path.write_bytes(line(dict(type='session_meta', payload=dict(id=OTHER))))
        with self.assertRaises(ValueError):
            s.resolve('m', 'codex', SID, 'title')
        outside = self.root / self.path.name
        outside.write_bytes(self.path.read_bytes())
        with self.assertRaises(ValueError):
            s.resolve('m', 'codex', SID, 'title', str(outside))
        with self.assertRaises(ValueError):
            s.resolve('m', 'codex', '../' + SID, 'title')

    def test_live_append_including_partial(self):
        src = s.LogSource(self.path)
        self.addCleanup(src.close)
        self.assertEqual(src.poll(), [('assistant', '내용')])
        more = line(message('abc', 'user'))
        with self.path.open('ab') as fp:
            fp.write(more[:-2])
            fp.flush()
            self.assertEqual(src.poll(), [])
            fp.write(more[-2:])
            fp.flush()
            self.assertEqual(src.poll(), [('user', 'abc')])
            self.assertEqual(src.poll(), [])
        self.path.write_bytes(b'')
        with self.assertRaises(ValueError):
            src.poll()

    def test_large_and_reverse(self):
        expected = [str(i) + 'x' * (i % 59) for i in range(6000)]
        expected[321] = 'a' * 400000
        self.path.write_bytes(b''.join(line(message(x)) for x in expected))
        src = s.LogSource(self.path)
        self.addCleanup(src.close)
        page = src.poll()
        self.assertLess(len(page), len(expected))
        pages = 0
        while True:
            old = src.older()
            if not old:
                break
            page = old + page
            pages += 1
        self.assertGreater(pages, 2)
        self.assertEqual([item[1] for item in page], expected)
        self.assertEqual(src.poll(), [])

    def test_skip_oversize(self):
        self.path.write_bytes(
            line(message('first')) + b'X' * (s.MAX_LINE + 20) + b'\n' + line(message('last'))
        )
        src = s.LogSource(self.path)
        self.addCleanup(src.close)
        latest = src.poll()
        rows = src.older() + latest
        self.assertEqual(rows, [('assistant', 'first'), ('assistant', 'last')])
        self.assertTrue(src.set_activity(True))
        latest = src.poll()
        rows = src.older() + latest
        self.assertEqual([r[0] for r in rows], ['assistant', 'tool', 'assistant'])

    def test_no_escape_or_developer_messages(self):
        self.assertEqual(list(s.decode(message('hidden', 'developer'), 'codex')), [])
        msg = message('\x1b]52;c;Evil\x07\x9b\u2066한글')
        self.assertEqual(list(s.decode(msg, 'codex')), [('assistant', ']52;c;Evil한글')])

    def test_claude(self):
        path = self.root / '.claude/projects/tmp' / (SID + '.jsonl')
        path.parent.mkdir(parents=True)
        path.write_bytes(
            line(dict(type='user', sessionId=SID, message=dict(role='user', content='한글')))
            + line(
                dict(
                    type='assistant',
                    sessionId=SID,
                    message=dict(
                        role='assistant',
                        content=[
                            dict(type='thinking', thinking='private'),
                            dict(type='text', text='answer'),
                            dict(type='tool_use', name='check', input={'n': 7}),
                            dict(
                                type='image',
                                source=dict(type='base64', media_type='image/png', data='AQ=='),
                            ),
                        ],
                    ),
                )
            )
        )
        src = s.resolve('local', 'claude', SID, 'title')
        self.addCleanup(src.close)
        self.assertEqual(src.poll(), [('user', '한글')])
        self.assertTrue(src.set_activity(True))
        self.assertEqual(
            src.poll(),
            [
                ('user', '한글'),
                ('assistant', 'answer'),
                ('tool', 'check\n{"n": 7}'),
                ('image', 'data:image/png;base64,AQ=='),
            ],
        )

    def test_agy(self):
        path = self.root / '.gemini/antigravity-cli/conversation_summaries.db'
        path.parent.mkdir(parents=True)
        db = sqlite3.connect(path)
        db.executescript('''
        CREATE TABLE conversation_summaries(conversation_id,title);
        CREATE TABLE conversations_fts(conversation_id,chunk_index,chunk_first_step,
        user_step_byte_offsets,agent_step_byte_offsets,user_body,agent_body);
        ''')
        db.execute('INSERT INTO conversation_summaries VALUES (?,?)', (SID, 'title'))
        db.execute(
            'INSERT INTO conversations_fts VALUES (?,0,1,?,?,?,?)',
            (SID, '[[1,0],[4,3]]', '[[2,0],[5,1]]', '가나', 'ab'),
        )
        db.commit()
        db.close()
        src = s.resolve('local', 'agy', SID, '')
        self.addCleanup(src.close)
        self.assertEqual(
            src.poll(), [('user', '가'), ('assistant', 'a'), ('user', '나'), ('assistant', 'b')]
        )

        db = sqlite3.connect(path)
        db.execute(
            'UPDATE conversations_fts SET user_body=?,user_step_byte_offsets=?,'
            'agent_body=?,agent_step_byte_offsets=?',
            ('Q', '[[1,0]]', 'runanswer', '[[2,0],[3,3]]'),
        )
        db.commit()
        db.close()
        self.assertTrue(src.set_activity(True))
        self.assertEqual(src.poll(), [('user', 'Q'), ('assistant', 'run'), ('assistant', 'answer')])
        self.assertTrue(src.set_activity(False))
        self.assertEqual(src.poll(), [('user', 'Q'), ('assistant', 'answer')])

    def test_transport_parsing(self):
        self.assertIsNone(s.argv_identity(['claude', '--resume', SID, '--fork-session']))
        self.assertIsNone(s.argv_identity(['claude', '--resume', SID, '--session-id', OTHER]))
        self.assertIsNone(s.direct_command(['ssh', 'example-host', 'codex resume ' + SID + ' ; echo test']))

        self.assertEqual(
            s.direct_command(['docker', 'exec', '-it', 'c', 'claude', '--resume', SID]),
            ('docker', 'c', ('claude', SID)),
        )
        self.assertEqual(
            s.direct_command(['ssh', 'example-host', 'codex resume ' + SID]), ('ssh', 'example-host', ('codex', SID))
        )
        self.assertIsNone(s.direct_command(['ssh', 'example-host', 'codex resume --last']))
        self.assertIsNone(s.direct_command(['docker', 'exec', '-it', 'c', 'bash']))
        self.assertIsNone(s.direct_command(['ssh', '-F', 'unsafe', 'codex', 'resume', SID]))
        with self.assertRaises(ValueError):
            s.open_source(machine='example-host')

    def test_selection_race_closes_log(self):
        def switched(pane, method, session):
            state = self.fake(pane, method, session)
            if method == 'process_info':
                self.pane['agent_session'] = dict(kind='id', agent='codex', value=OTHER)
            return state

        with patch.object(s, 'herdr', switched), self.assertRaises(ValueError):
            s.open_source()

    def test_herdr_rpc(self):
        class Client(socket.socket):
            def connect(self, path):
                assert path == '/fake'

        with patch.dict(os.environ, {'HERDR_SOCKET_PATH': '/fake'}):
            for method, key in [('get', 'pane'), ('read', 'read'), ('process_info', 'process_info')]:
                a, b = socket.socketpair()
                with b:
                    with Client(fileno=a.detach()) as client, patch.object(
                        s.socket, 'socket', return_value=client
                    ):
                        b.sendall(line(dict(result={key: self.pane})))
                        self.assertEqual(s.herdr('w2:p3', method), self.pane)
                    message = json.loads(b.recv(4096))
                    self.assertEqual(message['method'], 'pane.' + method)
                    self.assertEqual(message['params']['pane_id'], 'w2:p3')

    def test_ssh_profile_over_stdio(self):
        path = self.root / '.local/bin/herdr'
        path.parent.mkdir(parents=True)
        path.write_text(
            '#!/bin/sh\n'
            'test "$1" = "--session" && test "$2" = "example" && test "$3" = "pane" || exit 22\n'
            'case "$4" in\n'
            "get) echo '" + json.dumps(dict(result=dict(pane=self.pane))) + "' ;;\n"
            "process-info) echo '"
            + json.dumps(
                dict(
                    result=dict(process_info=dict(pane_id='w2:p3', foreground_processes=self.foreground))
                )
            )
            + "' ;;\n"
            '*) exit 23 ;;\nesac\n'
        )
        path.chmod(0o700)
        profile = dict(label='example-host', id='abcd', target='demo-host', session='example')
        orig = s.subprocess.Popen

        def runner(cmd, **kwargs):
            self.assertEqual(cmd[0], 'ssh')
            self.assertEqual(cmd[-2], 'demo-host')
            self.assertIn('-oBatchMode=yes', cmd)
            self.assertIn('-oStrictHostKeyChecking=yes', cmd)
            args = shlex.split(cmd[-1])
            return orig([sys.executable] + args[1:], **kwargs)

        with patch.object(s, 'profiles', return_value=[profile]), patch.object(
            s.subprocess, 'Popen', runner
        ):
            src = s.open_source('w2:p3', 'abcd')
            try:
                self.assertTrue(src.remote)
                self.assertIsNone(src.cwd)
                self.assertEqual(src.machine, 'example-host')
                self.assertEqual(src.poll(), [('assistant', '내용')])
                self.assertEqual(src.poll(), [])
            finally:
                src.close()
            self.assertEqual(src.child.returncode, 0)

    def exercise_cache(self, src):
        cache = src.cache()
        batch = src.poll()
        cache.update(enumerate(batch, 0))
        start, end = 0, len(batch)
        while True:
            old = src.older()
            if not old:
                break
            start -= len(old)
            cache.update(enumerate(old, start))
            self.assertLessEqual(len(cache.hot), 3)
        self.assertEqual(len(cache), 6001)
        self.assertEqual(cache[start], ('assistant', '내용'))
        self.assertEqual(cache[end - 1][1][:5], '5999 ')
        self.assertGreater(len(cache.starts), 4)
        for i in range(7):
            with self.path.open('ab') as fp:
                fp.write(line(message('live' + str(i))))
            cache.update(enumerate(src.poll(), end))
            end += 1
        self.assertEqual([v for r, v in cache.values()][-7:], ['live' + str(i) for i in range(7)])
        self.assertLessEqual(len(cache.hot), 3)
        self.assertEqual(cache[start + 1][1][:2], '0 ')
        self.assertEqual(cache[end - 1][1], 'live6')
        with self.assertRaises(KeyError):
            cache[start - 1]
        with self.assertRaises(KeyError):
            cache[end]
        self.assertEqual(src.poll(), [])
        self.assertTrue(src.reload_tail())
        cache.clear()
        self.assertFalse(cache)
        cache.update(enumerate(src.poll()))
        self.assertGreater(len(cache), 0)
        self.assertLess(len(cache), 6000)
        self.assertEqual(cache[len(cache) - 1][1], 'live6')

    def test_pagemap(self):
        with self.path.open('ab') as fp:
            for i in range(6000):
                fp.write(line(message(str(i) + ' ' + 'x' * 60)))
        src = s.LogSource(self.path)
        self.addCleanup(src.close)
        self.exercise_cache(src)

    def test_remote_pagemap(self):
        with self.path.open('ab') as fp:
            for i in range(6000):
                fp.write(line(message(str(i) + ' ' + 'x' * 60)))
        orig = s.subprocess.Popen

        def runner(cmd, **kwargs):
            return orig([sys.executable] + cmd[5:], **kwargs)

        with patch.object(s.subprocess, 'Popen', runner):
            src = s.Remote('docker', 'c', {'agent': 'codex', 'id': SID}, 'c')
            self.addCleanup(src.close)
            self.exercise_cache(src)

    def test_remote_worker_over_stdio(self):
        orig = s.subprocess.Popen

        def runner(cmd, **kwargs):
            self.assertEqual(cmd[:4], ['docker', 'exec', '-i', 'c'])
            return orig([sys.executable] + cmd[5:], **kwargs)

        with patch.object(s.subprocess, 'Popen', runner):
            src = s.Remote('docker', 'c', {'agent': 'codex', 'id': SID}, 'c')
            try:
                self.assertEqual(src.poll(), [('assistant', '내용')])
                self.assertEqual(src.poll(), [])
            finally:
                src.close()
            self.assertEqual(src.child.returncode, 0)


if __name__ == '__main__':
    unittest.main()
