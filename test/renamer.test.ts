import { describe, expect, it } from 'vitest';
import type { InputBox } from '../src/inputbox';
import { foregroundTty, MARK_DELAY_MS, MAX_FAILURES, NamePrefixer } from '../src/renamer';
import type { NativeStatus, SessionView } from '../src/types';

const view = (o: Partial<SessionView> = {}): SessionView => ({
  key: 'claude:s1', agent: 'claude', sessionId: 's1', filePath: '', totalTokens: 0, contextTokens: 0, lastActivityAt: 0, lastEventAt: 0,
  mapping: 'exact', status: 'idle', pid: 10, name: 'demo-1', nameSource: 'user', waitingSince: 1,
  tmux: { session: 'cji-demo', target: 'cji-demo:@1.%7', id: '1/$2' }, ...o,
});

/** 가짜 tmux — /rename 을 받으면 세션 파일 이름이 바뀐다 */
function rig(o: { box?: InputBox; name?: string; status?: NativeStatus; mode?: number; activityAgo?: number; accept?: boolean; nameSource?: 'user' | 'derived'; tty?: string } = {}) {
  const state = {
    now: 1_000_000_000, name: o.name ?? 'demo-1', status: o.status ?? ('idle' as NativeStatus), box: o.box ?? { kind: 'empty' } as InputBox,
    mode: o.mode ?? 0, activityAgo: o.activityAgo ?? 60_000, accept: o.accept ?? true, sent: [] as string[],
  };
  const p = new NamePrefixer({
    now: () => state.now, log: () => undefined,
    readNative: async () => ({ sessionId: 's1', status: state.status, name: state.name, nameSource: o.nameSource ?? 'user' }),
    readInputBox: () => state.box,
    foregroundTty: async () => ('tty' in o ? o.tty : 'ttys001'),
    tmux: async (a) => {
      if (a[0] === 'display-message') return `${state.mode} 2 41 $2 /dev/ttys001\n`;
      if (a[0] === 'list-clients') return `${Math.floor((state.now - state.activityAgo) / 1000)}\n`;
      if (a[0] === 'capture-pane') return 'screen';
      state.sent.push(a[a.length - 1]);
      const m = a[a.length - 1].match(/'\/rename (.+)'/);
      if (m && state.accept) state.name = m[1];
      if (a[a.length - 1].endsWith('C-u')) state.box = { kind: 'empty' };
      return '';
    },
  });
  const pass = async (v: SessionView, advance = 2_000): Promise<void> => {
    await p.pass([v], '[대기]', (x) => x.tmux?.session === 'cji-main');
    state.now += advance;
  };
  return { state, pass };
}

describe('NamePrefixer', () => {
  it('답이 온 뒤 5초가 지나면 붙이고, 확인하면 바로 뗀다', async () => {
    const { state, pass } = rig();
    await pass(view());
    expect(state.sent).toEqual([]);
    state.now += MARK_DELAY_MS;
    await pass(view());
    expect(state.sent).toEqual(["send-keys -t %7 -l '/rename [대기] demo-1' ; send-keys -t %7 Enter"]);
    await pass(view());
    expect(state.sent).toHaveLength(1);
    await pass(view({ waitingSince: undefined }));
    expect(state.name).toBe('demo-1');
  });

  it.each([
    ['쓰던 글이 있음', { box: { kind: 'text', text: '쓰던 글' } }],
    ['입력창인지 불확실', { box: { kind: 'unknown' } }],
    ['스크롤(복사 모드) 중', { mode: 1 }],
    ['방금 키를 눌렀음', { activityAgo: 1_000 }],
    ['일하는 중', { status: 'busy' }],
    ['뒤로 보낸 claude', { tty: undefined }],
    ['다른 터미널의 claude', { tty: 'ttys009' }],
    ['자동 이름', { nameSource: 'derived' }],
    ['tmux 명령에 위험한 글자', { name: "a'; kill-server" }],
  ] as Array<[string, Parameters<typeof rig>[0]]>)('치지 않는다 — %s', async (_, o) => {
    const { state, pass } = rig(o);
    for (let i = 0; i < 6; i++) await pass(view());
    expect(state.sent).toEqual([]);
  });

  it('쓰던 글을 비우면 그때 바꾼다', async () => {
    const { state, pass } = rig({ box: { kind: 'text', text: '쓰던 글' } });
    for (let i = 0; i < 5; i++) await pass(view());
    state.box = { kind: 'empty' };
    await pass(view());
    expect(state.name).toBe('[대기] demo-1');
  });

  it("터미널에 남은 '확인함' 은 지우고 접두어를 뗀다 — 확인 전이면 손대지 않는다", async () => {
    const { state, pass } = rig({ name: '[대기] demo-1', box: { kind: 'text', text: '확인함' } });
    await pass(view({ waitingSince: undefined }));
    expect(state.sent).toEqual([]);
    await pass(view({ waitingSince: undefined, ackAt: state.now - 1_000 })); // 카드 버튼 — 입력창의 글은 아직 안 보낸 것
    expect(state.sent).toEqual([]);
    const acked = view({ waitingSince: undefined, ackAt: state.now - 1_000, ackTyped: true });
    await pass(acked);
    expect(state.sent).toEqual(['send-keys -t %7 C-u']);
    await pass(acked);
    expect(state.name).toBe('demo-1');
  });

  it('이름이 안 바뀌면 세 번까지만 시도한다', async () => {
    const { state, pass } = rig({ accept: false });
    for (let i = 0; i < 40; i++) await pass(view());
    expect(state.sent).toHaveLength(MAX_FAILURES);
  });

  it('관제 세션·codex·tmux 밖 세션은 건드리지 않는다', async () => {
    const { state, pass } = rig();
    for (let i = 0; i < 5; i++) {
      await pass(view({ tmux: { session: 'cji-main', target: 'cji-main:@1.%1' } }));
      await pass(view({ agent: 'codex' }));
      await pass(view({ tmux: undefined }));
    }
    expect(state.sent).toEqual([]);
  });

  it('동기화된 칸·복사 모드·움직인 커서면 tmux 가 치지 않게 조건을 함께 보낸다', async () => {
    const calls: string[][] = [];
    const p = new NamePrefixer({
      log: () => undefined, readInputBox: () => ({ kind: 'empty' }), foregroundTty: async () => 'ttys001',
      readNative: async () => ({ sessionId: 's1', status: 'idle', name: '[대기] a-1', nameSource: 'user' }),
      tmux: async (a) => { calls.push(a); return a[0] === 'display-message' ? '0 2 41 $2 /dev/ttys001' : ''; },
    });
    await p.pass([view({ waitingSince: undefined })], '[대기]', () => false);
    const sent = calls.find((c) => c[0] === 'if-shell')!;
    expect(sent.slice(1, 5)).toEqual(['-F', '-t', '%7',
      '#{&&:#{==:#{pane_in_mode}#{pane_synchronized},00},#{&&:#{==:#{cursor_x},2},#{==:#{cursor_y},41}}}']);
  });

  it('foregroundTty: 없는 프로세스는 undefined', async () => {
    expect(await foregroundTty(99999999)).toBeUndefined();
  });
});
