export type InputBox = { kind: 'empty' } | { kind: 'text'; text: string } | { kind: 'unknown' };

type Line = { plain: string; text: string };

function updateDim(dim: boolean, sgr: string): boolean | undefined {
  const params = sgr.split(';').map(Number); // ESC[m is a reset.
  for (let i = 0; i < params.length; i++) {
    const code = params[i];
    if (code === 2) dim = true;
    else if (code === 0 || code === 22) dim = false;
    else if (code === 38 || code === 48 || code === 58) {
      // A palette index or RGB component can itself be 2, 0 or 22.
      const mode = params[++i];
      if (mode !== 5 && mode !== 2) return undefined;
      i += mode === 5 ? 1 : 3;
      if (i >= params.length) return undefined;
    }
  }
  return dim;
}

function readLines(screen: string): Line[] | undefined {
  // SGR, OSC (terminated by BEL or ST), ordinary text, or an unsupported escape.
  const tokens = /\x1b\[([\d;]*)m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[^\x1b]+|\x1b/g;
  const lines: Line[] = [];
  let dim: boolean | undefined = false;
  for (const row of screen.split(/\r?\n/)) {
    let plain = '';
    let text = '';
    for (const [part, sgr] of row.matchAll(tokens)) {
      if (sgr !== undefined) {
        dim = updateDim(dim, sgr);
        if (dim === undefined) return undefined;
      } else if (part === '\x1b') {
        return undefined;
      } else if (!part.startsWith('\x1b]')) {
        // Count the two lead characters even when they have their own styling.
        if (!dim) text += part.slice(Math.max(0, 2 - plain.length));
        plain += part;
      }
    }
    lines.push({ plain, text: text.trimEnd() });
  }
  return lines;
}

/** screen = `tmux capture-pane -e -p` output (visible pane only), cursor = #{cursor_x}/#{cursor_y} (0-based; x in terminal cells). */
export function readInputBox(screen: string, cursor: { x: number; y: number }): InputBox {
  const { x, y } = cursor;
  if (!Number.isInteger(x) || x < 0 || !Number.isInteger(y) || y < 0) return { kind: 'unknown' };
  const lines = readLines(screen);
  if (!lines || y >= lines.length) return { kind: 'unknown' };

  let top = y;
  let bottom = y;
  while (top >= 0 && !lines[top].plain.startsWith('────')) top--;
  while (bottom < lines.length && !lines[bottom].plain.startsWith('────')) bottom++;
  if (top < 0 || bottom === lines.length || top === bottom) return { kind: 'unknown' };

  const box = lines.slice(top + 1, bottom);
  if (!box.every(({ plain }, i) => plain.startsWith(i === 0 ? '❯\u00a0' : '  '))) {
    return { kind: 'unknown' };
  }
  if (y === top + 1 && x === 2 && box.every(line => !line.text)) return { kind: 'empty' };

  // tmux omits trailing spaces. On an otherwise blank line the cursor is our only evidence.
  const text = box.map(line => line.text).join('\n');
  return { kind: 'text', text: text || ' '.repeat(Math.max(1, x - 2)) };
}
