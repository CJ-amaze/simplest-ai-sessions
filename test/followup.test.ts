import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyClaudeLine, newClaudeAccum, recoverFollowUp } from '../src/adapters/claude';
import { applyCodexLine, newCodexAccum } from '../src/adapters/codex';
import { desiredName, fmtWait, stripPrefix, waitingSince } from '../src/followup';
import type { FollowUpInput } from '../src/followup';
import { StateStore } from '../src/store';

const at = (min: number): string => new Date(Date.UTC(2026, 11, 28, 1, min)).toISOString();
const ms = (min: number): number => Date.parse(at(min));
const row = (d: Record<string, unknown>): string => JSON.stringify(d);
// 실제 transcript(2.1.358)에서 본 줄 모양
const human = (min: number, text = '해줘', extra = {}): string =>
  row({ type: 'user', timestamp: at(min), origin: { kind: 'human' }, promptSource: 'typed', message: { content: text }, ...extra });
const peer = (min: number): string => row({
  type: 'user', timestamp: at(min), isMeta: true, promptSource: 'system', origin: { kind: 'peer', from: 'uds:/tmp/x' },
  message: { content: 'Another Claude session sent a message' },
});
const task = (min: number): string => row({
  type: 'user', timestamp: at(min), promptSource: 'system', origin: { kind: 'task-notification' }, message: { content: '<task-notification>' },
});
const reply = (min: number, extra = {}): string =>
  row({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'text', text: '했습니다' }] }, ...extra });
const toolResult = (min: number): string => row({
  type: 'user', timestamp: at(min), message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] },
});
const feed = (...lines: string[]) => {
  const acc = newClaudeAccum();
  for (const l of lines) applyClaudeLine(acc, l);
  return acc;
};
const wait = (acc: Partial<FollowUpInput>, o: Partial<FollowUpInput> = {}): number | undefined =>
  waitingSince({ status: 'idle', processAlive: true, nativeStatus: 'idle', lastHumanAt: acc.lastHumanAt, lastReplyAt: acc.lastReplyAt, ...o });

describe('후속 대기 판정', () => {
  it('답이 오면 그 시각부터 대기, 다음 요청을 보내면 해제', () => {
    const acc = feed(human(0), toolResult(1), reply(2));
    expect(wait(acc)).toBe(ms(2));
    applyClaudeLine(acc, human(3));
    expect(wait(acc)).toBeUndefined();
  });

  it('일하는 중·백그라운드 명령이 도는 중·끝난 세션은 대기가 아니다', () => {
    const acc = feed(human(0), reply(1));
    expect(wait(acc, { status: 'running', nativeStatus: 'busy' })).toBeUndefined();
    expect(wait(acc, { nativeStatus: 'shell' })).toBeUndefined();
    expect(wait(acc, { status: 'exited' })).toBeUndefined();
    expect(wait(acc, { status: 'approval' })).toBeUndefined();
    expect(wait(acc, { processAlive: undefined })).toBeUndefined();
  });

  it('다른 세션이 시킨 일의 답은 세지 않지만, 사람에게 온 이전 답은 계속 기다린다', () => {
    expect(wait(feed(peer(0), reply(1)))).toBeUndefined();
    expect(wait(feed(human(0), reply(1), peer(5), reply(6)))).toBe(ms(1));
  });

  it('peer 턴 중의 출처 없는 줄(도구 결과·메타)은 턴 출처를 바꾸지 않는다', () => {
    const meta = row({ type: 'user', timestamp: at(6), isMeta: true, message: { content: '<system-reminder>' } });
    expect(wait(feed(human(0), reply(1), peer(5), toolResult(6), meta, reply(7)))).toBe(ms(1));
  });

  it('확인한 뒤 프로그램(sdk)이 보낸 요청의 답은 다시 켜지 않는다', () => {
    const acc = feed(human(0), reply(1), human(5, 'x', { promptSource: 'sdk' }), reply(6));
    expect(wait(acc, { ackAt: ms(2) })).toBeUndefined();
  });

  it('턴 중에 사람이 끼워 넣은 글도 사람의 요청이다', () => {
    const queued = row({
      type: 'attachment', timestamp: at(2), attachment: { type: 'queued_command', prompt: '이것도', origin: { kind: 'human' } },
    });
    expect(wait(feed(peer(0), queued, reply(3)))).toBe(ms(3));
  });

  it('확인함을 누르면 꺼지고, 그 뒤 백그라운드 작업이 끝나 새 답이 오면 다시 켜진다', () => {
    const acc = feed(human(0), reply(1));
    expect(wait(acc, { ackAt: ms(2) })).toBeUndefined();
    applyClaudeLine(acc, task(5));
    applyClaudeLine(acc, reply(6));
    expect(wait(acc, { ackAt: ms(2) })).toBe(ms(6));
  });

  it('Esc 로 멈춘 세션은 대기가 아니다', () => {
    const esc = row({ type: 'user', timestamp: at(2), message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
    expect(wait(feed(human(0), reply(1), esc))).toBeUndefined();
  });

  it('/rename 기록·막힌 확인함·요약 줄·sdk 요청·사이드체인은 사람의 요청도 답도 아니다', () => {
    const acc = feed(
      human(0), reply(1),
      row({ type: 'system', subtype: 'local_command', timestamp: at(2), content: '<command-name>/rename</command-name>' }),
      row({ type: 'user', timestamp: at(2), isMeta: true, message: { content: 'The user named this session "[대기] a"' } }),
      row({ type: 'system', subtype: 'informational', timestamp: at(3), content: 'UserPromptSubmit operation blocked by hook' }),
      row({ type: 'user', timestamp: at(4), isCompactSummary: true, message: { content: '요약' } }),
      reply(5, { isSidechain: true }),
    );
    expect(wait(acc)).toBe(ms(1));
    expect(wait(feed(human(0, 'x', { promptSource: 'sdk' }), reply(1)))).toBeUndefined();
  });

  it('질문 창을 띄운 세션은 누가 시킨 턴이든 대기', () => {
    const acc = feed(peer(0), reply(1));
    expect(wait(acc, { nativeStatus: 'waiting', lastWorkAt: ms(1) })).toBe(ms(1));
    expect(wait(acc, { nativeStatus: 'waiting', lastWorkAt: ms(1), ackAt: ms(2) })).toBeUndefined();
  });

  it('Codex: 끝까지 간 턴만 답으로 세고 exec 는 뺀다', () => {
    const acc = newCodexAccum();
    const ev = (min: number, type: string): string => row({ type: 'event_msg', timestamp: at(min), payload: { type } });
    applyCodexLine(acc, ev(0, 'task_started'));
    applyCodexLine(acc, ev(1, 'task_complete'));
    const f = () => ({ status: 'idle' as const, processAlive: true, lastHumanAt: acc.turnStartedAtMs, lastReplyAt: acc.lastReplyAtMs });
    expect(waitingSince(f())).toBe(ms(1));
    expect(waitingSince({ ...f(), sessionSource: 'exec' })).toBeUndefined();
    applyCodexLine(acc, ev(2, 'task_started'));
    applyCodexLine(acc, ev(3, 'turn_aborted'));
    expect(waitingSince(f())).toBeUndefined();
  });
});

describe('이름 접두어', () => {
  it('붙이고 떼기 — 겹쳐 붙지 않는다', () => {
    expect(desiredName('hr-portal-1216-1033', true, '[대기]')).toBe('[대기] hr-portal-1216-1033');
    expect(desiredName('[대기] a', true, '[대기]')).toBe('[대기] a');
    expect(desiredName('[대기] [대기] a', false, '[대기]')).toBe('a');
    expect(stripPrefix('a', '')).toBe('a');
    expect(desiredName('development', false, 'dev')).toBe('development'); // 이름이 접두어 글자로 시작할 뿐
  });
  it('fmtWait', () => {
    expect([10_000, 12 * 60_000, 60 * 60_000, 185 * 60_000, 24 * 3600_000, 52 * 3600_000].map(fmtWait))
      .toEqual(['now', '12m', '1h', '3h 5m', '1d', '2d 4h']);
  });
});

describe('recoverFollowUp — 부트스트랩 창 밖의 사람 요청', () => {
  const file = (lines: string[]): string => {
    const p = join(mkdtempSync(join(tmpdir(), 'sas-')), 't.jsonl');
    writeFileSync(p, lines.join('\n') + '\n');
    return p;
  };
  const filler = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => row({ type: 'system', timestamp: at(3), content: `한글 채움 ${i} `.repeat(200) }));

  it('수 MB 앞의 요청과 답을 찾고, 토큰은 건드리지 않는다', async () => {
    const p = file([human(0), reply(1), ...filler(600), peer(8), reply(9, { message: { content: [], usage: { output_tokens: 5 } } })]);
    const acc = newClaudeAccum();
    expect(await recoverFollowUp(acc, p)).toBe(true);
    expect(wait(acc)).toBe(ms(1));
    expect(acc.output).toBe(0);
  });

  it('본문에 인용된 표식·sdk 요청에 속지 않고, 없으면 false', async () => {
    const quoted = reply(5, { message: { content: [{ type: 'text', text: '"origin":{"kind":"human"' }] } });
    expect(await recoverFollowUp(newClaudeAccum(), file([peer(0), reply(1), quoted, human(6, 'x', { promptSource: 'sdk' })]))).toBe(false);
    const acc = newClaudeAccum();
    expect(await recoverFollowUp(acc, file([human(0), reply(1), quoted, human(6, 'x', { promptSource: 'sdk' })]))).toBe(true);
    expect(acc.lastHumanAt).toBe(ms(0));
  });

  it('읽는 사이 더 새 값이 들어와 있으면 덮지 않는다', async () => {
    const acc = newClaudeAccum();
    acc.lastHumanAt = ms(30);
    await recoverFollowUp(acc, file([human(0), reply(1)]));
    expect(acc.lastHumanAt).toBe(ms(30));
  });
});

describe('StateStore 후속 대기', () => {
  const seed = (id: string): StateStore => {
    const s = new StateStore();
    s.applyPatch({ agent: 'claude', sessionId: id, filePath: '/x', fields: { lastActivityAt: ms(1), lastHumanAt: ms(0), lastReplyAt: ms(1) } }, ms(1));
    s.setProcess(`claude:${id}`, { pid: 1, alive: true, nativeStatus: 'idle' });
    return s;
  };
  it('list 가 waitingSince 를 주고, setAck 로 꺼지며 뒤로 가지 않는다', () => {
    const s = seed('a');
    expect(s.list(ms(9))[0].waitingSince).toBe(ms(1));
    s.setAck('claude:a', ms(2));
    s.setAck('claude:a', ms(0));
    expect(s.list(ms(9))[0].waitingSince).toBeUndefined();
  });
  it('관제 세션과 서브에이전트는 표시하지 않는다', () => {
    const s = seed('a');
    s.applyPatch({ agent: 'claude', sessionId: 'kid', filePath: '/y', fields: { lastActivityAt: ms(1), lastHumanAt: ms(0), lastReplyAt: ms(1) } }, ms(1));
    s.setProcess('claude:kid', { pid: 2, alive: true, nativeStatus: 'idle', parentKey: 'claude:a' });
    expect(s.list(ms(9))[0].children?.[0].waitingSince).toBeUndefined();
    s.followUpExcluded = (x) => x.key === 'claude:a';
    expect(s.list(ms(9))[0].waitingSince).toBeUndefined();
  });
});
