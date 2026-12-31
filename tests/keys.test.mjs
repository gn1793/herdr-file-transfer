import test from 'node:test';
import assert from 'node:assert/strict';
import {editKey, readKeys} from '../lib/herdr/keys.mjs';

const F = 'file-transfer';
const M = 'rich-viewer';
const f = 'prefix+f';
const m = 'prefix+m';
const oldF = [
  '# HFT SSH picker for Herdr',
  '[[keys.command]]',
  'key = "prefix+f"',
  'type = "popup"',
  'command = \'exec "$HOME/.local/bin/hft-ssh.command"\'',
  'description = "SSH File Transfer"',
  'width = "95%"',
  'height = "90%"',
  '',
].join('\n');
const oldM = [
  '# BEGIN herdr-rich-viewer',
  '[[keys.command]]',
  'key = "prefix+m"',
  'type = "popup"',
  'command = \'exec "$HOME/.local/share/herdr-rich-viewer/rich-viewer"\'',
  'description = "Rich Viewer"',
  'width = "96%"',
  'height = "94%"',
  '# END herdr-rich-viewer',
  '',
].join('\n');

test('recognizes both legacy installers byte for byte and leaves them unchanged', () => {
  assert.equal(editKey('', F, f), oldF);
  assert.equal(editKey('', M, m), oldM);
  const config = oldF + '\n' + oldM;
  assert.deepEqual(readKeys(config), [{key: f, feature: F}, {key: m, feature: M}]);
  assert.equal(editKey(config, F, f), config);
  assert.equal(editKey(config, M, m), config);
  assert.equal(editKey(config, M, m, 'remove'), oldF);
  assert.equal(editKey(config, F, f, 'remove'), oldM);
});

test('installing and removing in either order preserves original text', () => {
  for (const original of ['', '# retain my comment', '[keys]\nprefix = "ctrl+b"\n',
    '[keys]\r\n# retained\r\nprefix = "ctrl+b"\r\n\r\n']) {
    const both = editKey(editKey(original, F, f), M, m);
    if (original.includes('\r\n')) assert.doesNotMatch(both, /(?<!\r)\n/);
    assert.equal(editKey(editKey(both, F, f, 'remove'), M, m, 'remove'), original);
    assert.equal(editKey(editKey(both, M, m, 'remove'), F, f, 'remove'), original);
    assert.equal(editKey(original, M, m, 'remove'), original);
  }
});

test('a key change affects just the selected key and checks the previous binding', () => {
  const config = oldF + '\n' + oldM + '\n# keep\n[ui]\nstyle = "demo"\n';
  const changed = editKey(config, M, 'prefix+3', 'set', m);
  assert.equal(changed, config.replace('prefix+m', 'prefix+3'));
  assert.equal(editKey(changed, M, 'prefix+3'), changed);
  assert.throws(() => editKey(changed, M, 'prefix+k', 'set', m));
  assert.throws(() => editKey(changed, M, m, 'remove'));
  assert.throws(() => editKey(changed, M, f, 'set', 'prefix+3'));
  assert.equal(editKey(changed, M, m, 'set', 'prefix+3'), config);
  assert.equal(editKey(changed, M, 'prefix+3', 'remove'), oldF + '\n# keep\n[ui]\nstyle = "demo"\n');
});

test('never adopts a manually configured command even if it launches the same executable', () => {
  const manual = oldF.slice(oldF.indexOf('[['));
  assert.deepEqual(readKeys(manual), [{key: f, feature: null}]);
  assert.throws(() => editKey(manual, F, f), /in use/);
  assert.equal(editKey(manual, F, f, 'remove'), manual);
  assert.equal(editKey(editKey(manual, M, m), M, m, 'remove'), manual);
});

test('malformed markers, altered commands and extra popup properties cannot be overwritten or removed', () => {
  for (const [id,key,text] of [
    [M, m, oldM.replace('# END herdr-rich-viewer\n', '')],
    [M, m, oldM.replace('# BEGIN herdr-rich-viewer\n', '')],
    [M, m, oldM.replace('96%', '90%')],
    [F, f, oldF.replace('hft-ssh.command', 'other')],
    [F, f, oldF + '# keep\nextra = 42\n'],
    [M, m, oldM + 'extra = 42\n'],
    [F, f, oldF + oldF],
    [M, m, oldM + oldM],
  ]) {
    assert.throws(() => editKey(text, id, key));
    assert.throws(() => editKey(text, id, key, 'remove'));
  }
});

test('detects user bindings in other Herdr settings and aliases', () => {
  for (const config of [
    '[[ keys . command ]]\n key = \'PREFIX+M\' # custom\n',
    '[keys]\ncopy = "prefix+m"\n',
    '[keys]\ncustom = ["prefix+z", "prefix+m"]\n',
    '[keys]\ncustom = [\n "prefix+m",\n]\n',
    '[[keys.command]]\nkey = "ctrl+b+m"\n',
    '[keys]\nprefix = "ctrl+a"\n[[keys.command]]\nkey = "ctrl+a+m"\n',
    '[[keys.command]]\n"key" = "prefix\\u002bm"\n',
    'keys.command = [{key="prefix+m", type="popup"}]\n',
    'keys = {command = [{key="prefix+m", type="popup"}]}\n',
    '[[keys.command]]\nkey = "prefix\\U0000002Bm"\n',
    '[[keys.command]]\nkey = """prefix+m"""\n',
  ]) {
    assert.throws(() => editKey(config, M, m), /in use/);
  }
});

test('never lists unrelated key fields, descriptions or command payloads', () => {
  const config = [
    'keys.command = [{key="prefix+k", type="popup", command="echo alpha+beta"}]',
    '[unrelated]', 'key = "unrelated-value"', 'label = "prefix+m"',
    '[[keys.command]]', 'key = "prefix+4"', 'command = "prefix+r"',
    'description = "prefix+q"', '',
  ].join('\n');
  assert.deepEqual(readKeys(config), [
    {key: 'prefix+k', feature: null},
    {key: 'prefix+4', feature: null},
  ]);
});

test('ignores comments and example blocks embedded inside TOML strings', () => {
  const config = '# key = "prefix+m"\n[example]\nmessage = """\n' + oldM +
    '"""\nlabel = "prefix+m"\n[[keys.command]]\nkey = "prefix+t"\ncommand = \'echo "# prefix+m"\'\n';
  assert.deepEqual(readKeys(config), [{key: 'prefix+t', feature: null}]);
  assert.equal(editKey(editKey(config, M, m), M, m, 'remove'), config);
  assert.throws(() => editKey('text = """still open', M, m));
});

test('rejects invalid input before editing', () => {
  for (const key of ['prefix+!', 'ctrl+b+m', 'prefix+ab', 'prefix+m\n', 'prefix+m"\nrun="bad', undefined]) {
    assert.throws(() => editKey('', M, key));
  }
  assert.throws(() => editKey('', 'constructor', f));
  assert.throws(() => editKey('', F, f, 'delete-all'));
});
