import { emitKeypressEvents } from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const ESC = "\x1b";
const MOUSE = ESC + "[<", PASTE = ESC + "[200~", END = ESC + "[201~";

function report(fields, end) {
  const match = /^(\d{1,3});(\d{1,6});(\d{1,6})$/.exec(fields);
  if (!match || (end !== "M" && end !== "m")) return;
  const code = Number(match[1]), x = Number(match[2])-1, y = Number(match[3])-1;
  const button = code & 3;
  // Ignore extra buttons, hover without a pressed button, and horizontal scroll.
  if (x < 0 || y < 0 || code >= 128 || button === 3) return;
  const event = { x, y, button, shift: !!(code & 4), alt: !!(code & 8), ctrl: !!(code & 16) };
  if (code & 64) {
    if (button > 1 || end === "m" || (code & 32)) return;
    return { ...event, type: "wheel", delta: button ? 1 : -1 };
  }
  return { ...event, type: end === "m" ? "up" : (code & 32) ? "drag" : "down" };
}

// Keep readline's keyboard handling, but intercept SGR mouse reports before
// readline can mistake the trailing coordinates or "m" for user keystrokes.
export function bindInput(input, keypress, mouse) {
  const decoder = new StringDecoder("utf8");
  const keys = new PassThrough();
  emitKeypressEvents(keys, { escapeCodeTimeout: 0 });
  keys.on("keypress", keypress);
  let prefix = "", fields = null, paste = false, timer, closed = false;
  const escape = () => keys.emit("keypress", undefined,
    { name:"escape", sequence:ESC, ctrl:false, meta:true, shift:false });

  function read(chunk) {
    clearTimeout(timer);
    let keyboard = "";
    const flush = () => {
      if (keyboard && !closed) keys.write(keyboard);
      keyboard = "";
    };
    for (const ch of decoder.write(chunk)) {
      if (closed) return;
      if (fields !== null) {
        if (ch === ESC) { fields = null; prefix = ESC; continue; }
        if (/[0-9;]/.test(ch)) {
          // A malformed report may be arbitrarily long. Bound the buffer.
          if (fields.length < 18) fields += ch;
          continue;
        }
        const event = report(fields, ch);
        fields = null;
        if (event) mouse(event);
        continue;
      }
      if (paste) {
        // Paste contents are data, including embedded escape sequences and
        // control bytes. Only the matching end marker resumes key handling.
        const data = prefix + ch;
        if (data === END) {
          prefix = "";
          paste = false;
          keys.write(END);
        } else if (END.startsWith(data)) {
          prefix = data;
        } else {
          prefix = ch === ESC ? ESC : "";
          for (const text of prefix ? data.slice(0, -1) : data) {
            if (!closed) keypress(text, { name: "paste-text", sequence: text });
          }
        }
        continue;
      }
      if (ch === ESC) {
        // A second ESC starts a fresh sequence even if the preceding key
        // and the first mouse report arrived in the same terminal read.
        if (prefix === ESC) { flush(); escape(); }
        prefix = ESC;
        continue;
      }
      if (!prefix) { keyboard += ch; continue; }
      prefix += ch;
      if (prefix === MOUSE) {
        prefix = "";
        flush();
        fields = "";
      } else if (prefix === PASTE) {
        prefix = "";
        paste = true;
        keyboard += PASTE;
        flush();
      } else if (!MOUSE.startsWith(prefix) && !PASTE.startsWith(prefix)) {
        keyboard += prefix;
        prefix = "";
      }
    }
    flush();
    // Escape may be a standalone key or the first byte of a split report.
    if (!closed && !paste && prefix === ESC) {
      timer = setTimeout(() => {
        prefix = "";
        escape();
      }, 80);
    }
  }

  input.on("data", read);
  return () => {
    closed = true;
    clearTimeout(timer);
    input.off("data", read);
    keys.off("keypress", keypress);
    keys.destroy();
  };
}
