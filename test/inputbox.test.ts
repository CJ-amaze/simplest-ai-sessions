import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readInputBox, type InputBox } from '../src/inputbox';

type Fixture = {
  name: string;
  screen: string;
  cursor: { x: number; y: number };
  expect: { kind: InputBox['kind']; text?: string };
};

const start = { x: 2, y: 1 };
const prompt = '❯\u00a0';
const box = (content: string) => '────\n' + prompt + content + '\n──── probe-a ─\n';

describe('readInputBox', () => {
  const fixtures: Fixture[] = JSON.parse(readFileSync(join(__dirname, 'fixtures/inputbox.json'), 'utf8'));
  it.each(fixtures)('$name', ({ screen, cursor, expect: expected }) => {
    const result = readInputBox(screen, cursor);
    expect(result.kind).toBe(expected.kind);
    if (result.kind === 'text') {
      if (expected.text === undefined) expect(result.text.length).toBeGreaterThan(0);
      else expect(result.text).toBe(expected.text);
    }
  });

  it('accepts a blank prompt with CRLF and no final newline', () => {
    expect(readInputBox('────\r\n' + prompt + '\r\n──── probe-a ─', start)).toEqual({ kind: 'empty' });
  });

  it.each(['38;5;2', '48;5;2', '38;2;1;2;3', '48;2;2;2;2'])(
    'keeps typed text when color parameters contain 2 (%s)', color => {
      expect(readInputBox(box('\x1b[' + color + 'm한글'), start)).toEqual({ kind: 'text', text: '한글' });
    },
  );

  it.each(['2;38;5;1', '2;48;5;22', '2;38;2;0;22;0', '2;48;2;22;0;1', '38;5;0;2'])(
    'recognizes dim hints in combined SGR (%s)', sgr => {
      expect(readInputBox(box('\x1b[' + sgr + 'mhint'), start)).toEqual({ kind: 'empty' });
    },
  );

  it.each(['0', '22', '', '38;5;2;22', '48;2;2;0;22;0'])(
    'keeps only non-dim runs after a reset (%s)', reset => {
      const content = 'one\x1b[2mhint\x1b[' + reset + 'm two\x1b[2mmore';
      expect(readInputBox(box(content), start)).toEqual({ kind: 'text', text: 'one two' });
    },
  );

  it('tracks dim across rules and wrapped lines, including a styled prompt', () => {
    const screen = '\x1b[2m────\n❯\x1b[36m\u00a0hint\n  more\x1b[22mtyped\n────';
    expect(readInputBox(screen, start)).toEqual({ kind: 'text', text: '\ntyped' });
    expect(readInputBox(screen.replace('typed', ''), start)).toEqual({ kind: 'empty' });
  });

  it('strips OSC hyperlinks terminated by ST or BEL without losing their labels', () => {
    const content = '\x1b]8;;https://example.org\x1b\\label\x1b]8;;\x07\x1b[2mhint';
    expect(readInputBox(box(content), start)).toEqual({ kind: 'text', text: 'label' });
  });

  it('uses the rules around the cursor and trims each line after removing its lead', () => {
    const screen = box('earlier') + box('  first   \n    second  \n  third');
    expect(readInputBox(screen, { x: 5, y: 5 })).toEqual({ kind: 'text', text: '  first\n  second\nthird' });
  });

  it.each(['', '\x1b[2mhint'])('protects spaces only evidenced by the cursor (%s)', content => {
    expect(readInputBox(box(content), { x: 5, y: 1 })).toEqual({ kind: 'text', text: '   ' });
    expect(readInputBox(box(content + '\n  '), { x: 2, y: 2 })).toEqual({ kind: 'text', text: '\n' });
  });

  it.each([
    '────\n❯ menu\n────',
    '────\n!\u00a0\n────',
    'no rule\n' + prompt + '\n────',
    '────\n' + prompt,
    box('\n unindented'),
    box('\n' + prompt),
    box('\x1b[38;2mtyped'),
    box('\x1b]8;;unterminated'),
  ])('rejects an unrecognized box or escape in %j', screen => {
    expect(readInputBox(screen, start)).toEqual({ kind: 'unknown' });
  });

  it.each([-1, 0, 2, 3, 100])('rejects a cursor outside the box at y=%i', y => {
    expect(readInputBox(box(''), { x: 2, y })).toEqual({ kind: 'unknown' });
  });
});
