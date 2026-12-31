// Manage the exact popup templates shipped by the two original installers.
// Never round-trip a user's config through a TOML serializer.
const popups = {
  'file-transfer': {
    begin: '# HFT SSH picker for Herdr',
    command: 'exec "$HOME/.local/bin/hft-ssh.command"',
    description: 'SSH File Transfer', width: '95%', height: '90%',
  },
  'rich-viewer': {
    begin: '# BEGIN herdr-rich-viewer', end: '# END herdr-rich-viewer',
    command: 'exec "$HOME/.local/share/herdr-rich-viewer/rich-viewer"',
    description: 'Rich Viewer', width: '96%', height: '94%',
  },
};
const allowed = /^prefix\+[a-z0-9]$/;
function block(id, key) {
  const p = popups[id];
  return [
    p.begin, '[[keys.command]]', 'key = "' + key + '"', 'type = "popup"',
    "command = '" + p.command + "'", 'description = "' + p.description + '"',
    'width = "' + p.width + '"', 'height = "' + p.height + '"',
    ...(p.end ? [p.end] : []),
  ];
}

// Only locate statements, comments and quoted values. Keep multiline strings and
// arrays whole so an example pasted into a string cannot be mistaken for a popup.
// Herdr itself validates the full candidate document before it is published.
function statements(text) {
  const rows = [];
  let start = 0, tokens = [], depth = 0;
  const malformed = () => { throw Error('Incomplete Herdr TOML. Existing config preserved.'); };
  for (let i = 0; i <= text.length;) {
    const ch = text[i];
    if (i === text.length || ch === '\n') {
      if (!depth) {
        if (tokens.length) rows.push({start, end: Math.min(i + 1, text.length), tokens});
        start = i + 1;
        tokens = [];
      }
      i++;
    } else if (ch === '#') {
      let end = text.indexOf('\n', i);
      if (end < 0) end = text.length;
      if (!tokens.length) tokens.push(text.slice(i, end).trimEnd());
      i = end;
    } else if (ch === '"' || ch === "'") {
      const delimiter = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += delimiter.length;
      const from = i;
      while (!text.startsWith(delimiter, i)) {
        if (i >= text.length || (delimiter.length === 1 && text[i] === '\n')) malformed();
        i += ch === '"' && text[i] === '\\' ? 2 : 1;
      }
      // Triple-quoted TOML can end in one or two literal quotes.
      if (delimiter.length === 3) {
        for (let n = 0; n < 2 && text[i + 3] === ch; n++) i++;
      }
      let value = text.slice(from, i);
      if (ch === '"') {
        value = value.replace(/\\(U[\da-fA-F]{8}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|.)/g,
          (_, escape) => escape.length === 1 ? escape : String.fromCodePoint(parseInt(escape.slice(1), 16)));
      }
      tokens.push(value);
      i += delimiter.length;
    } else if ('[]=.,{}'.includes(ch)) {
      if ('[{'.includes(ch)) depth++;
      if (']}'.includes(ch) && --depth < 0) malformed();
      tokens.push(ch);
      i++;
    } else if (/\s/.test(ch)) {
      i++;
    } else {
      const from = i++;
      while (i < text.length && !/[\s#"'\[\]=.,{}]/.test(text[i])) i++;
      tokens.push(text.slice(from, i));
    }
  }
  if (depth) malformed();
  return rows;
}

function inspect(text) {
  const rows = statements(text);
  const bindings = [], owned = new Map(), edited = new Set();
  let table = '', prefix = 'ctrl+b';
  const normalize = value => value.toLowerCase().replace(/\s+/g, '');
  for (const row of rows) {
    const t = row.tokens;
    if (t[0] === '[') {
      table = t.join('');
      continue;
    }
    const equals = t.indexOf('=');
    if (equals < 1) continue;
    const field = t.slice(0, equals).join('');
    const path = table === '[keys]' ? 'keys.' + field : field;
    const command = table === '[[keys.command]]' || path === 'keys.command' || path === 'keys';
    if (!command && !path.startsWith('keys.')) continue;
    if (path === 'keys.prefix' && t[equals + 1]) {
      prefix = normalize(t[equals + 1]);
      continue;
    }
    for (let i = equals + 1; i < t.length; i++) {
      const key = normalize(t[i]);
      if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(key)) continue;
      // A config can also contain private "key" fields in unrelated tables.
      // Only surface key bindings, never a command body or a description.
      if (command ? (t[i - 1] === '=' && t[i - 2] === 'key') : key.includes('+')) {
        bindings.push({row, key, feature: null});
      }
    }
  }

  // The HFT template has no end marker. An extra property before the next
  // table belongs to that popup, and must prevent removing its table header.
  for (const [id, popup] of Object.entries(popups)) {
    const starts = rows.filter(r => r.tokens[0] === popup.begin);
    const ends = popup.end ? rows.filter(r => r.tokens[0] === popup.end) : [];
    if (!starts.length && !ends.length) continue;
    const first = rows.indexOf(starts[0]);
    const binding = bindings.find(b => b.row === rows[first + 2]);
    if (starts.length !== 1 || (popup.end && ends.length !== 1) || !binding || !allowed.test(binding.key)) {
      edited.add(id);
      continue;
    }
    const expected = block(id, binding.key);
    const after = first + expected.length;
    const next = rows.slice(after).find(r => !r.tokens[0].startsWith('#'));
    const start = starts[0].start, end = rows[after - 1]?.end;
    if (!end || text.slice(start, end).replace(/\r\n/g, '\n').replace(/\n$/, '') !== expected.join('\n') ||
        (next && next.tokens[0] !== '[')) {
      edited.add(id);
      continue;
    }
    binding.feature = id;
    owned.set(id, {key: binding.key, position: binding.row.start, start, end});
  }
  return {bindings, owned, edited, prefix};
}

export function readKeys(text) {
  return inspect(text).bindings.map(({key, feature}) => ({key, feature}));
}

export function editKey(text, featureId, key, action = 'set', previousKey = undefined) {
  if (typeof featureId !== 'string' || !Object.hasOwn(popups, featureId)) throw Error('Unknown feature');
  if (!['set', 'remove'].includes(action)) throw Error('Unsupported key action');
  const valid = k => typeof k === 'string' && allowed.test(k);
  if (!valid(key) || (previousKey !== undefined && !valid(previousKey))) {
    throw Error('Use prefix+ followed by one lowercase letter or digit.');
  }
  const {bindings, owned, edited, prefix} = inspect(text);
  const current = owned.get(featureId);
  if (edited.has(featureId) || (current && current.key !== (previousKey ?? key))) {
    throw Error('Modified ' + featureId + ' shortcut. Existing config preserved.');
  }
  if (action === 'remove') {
    if (!current) return text;
    let head = text.slice(0, current.start), tail = text.slice(current.end);
    // Undo only the separator added by the installer.
    if (/\n\r?\n$/.test(head) || head === '\n' || head === '\r\n' || (!tail && !text.endsWith('\n'))) {
      head = head.replace(/\r?\n$/, '');
    } else if (!head) {
      tail = tail.replace(/^\r?\n/, '');
    }
    return head + tail;
  }
  const aliases = new Set([key, prefix + '+' + key.at(-1)]);
  if (bindings.some(b => b.feature !== featureId && aliases.has(b.key))) {
    throw Error('Herdr ' + key + ' is already in use. Existing config preserved.');
  }
  if (current) {
    const position = current.position + 'key = "'.length;
    return text.slice(0, position) + key + text.slice(position + current.key.length);
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text + (text ? eol : '') + block(featureId, key).join(eol)
    + (!text || text.endsWith('\n') ? eol : '');
}
