import { describe, expect, it } from 'vitest';
import { fmtTokens, renderCards, renderShell } from '../src/render';
import type { SessionView } from '../src/types';

function view(over: Partial<SessionView>): SessionView {
  return {
    key: 'claude:a', agent: 'claude', sessionId: 'a', filePath: '/x',
    totalTokens: 0, contextTokens: 0, lastActivityAt: 0, lastEventAt: 0,
    mapping: 'none', status: 'idle', ...over,
  };
}

describe('fmtTokens', () => {
  it('천/백만 단위 축약', () => {
    expect(fmtTokens(999)).toBe('999');
    expect(fmtTokens(614_493)).toBe('614k');
    expect(fmtTokens(1_500_000)).toBe('1.5M');
  });
});

describe('renderCards', () => {
  it('카드에 핵심 필드 표시', () => {
    const html = renderCards([view({
      agent: 'claude', model: 'claude-fable-5', mode: 'bypassPermissions',
      topic: '모니터 설계', cwd: '/Users/dev/Desktop/CJI', gitBranch: 'main',
      totalTokens: 142_000, contextTokens: 480_000, contextWindow: 1_000_000,
      costUsd: 3.2, status: 'running', terminalName: 'zsh',
    })]);
    expect(html).toContain('claude');
    expect(html).toContain('claude-fable-5');
    expect(html).toContain('bypassPermissions');
    expect(html).toContain('모니터 설계');
    expect(html).toContain('142k');
    expect(html).toContain('48%');
    expect(html).toContain('$3.20');
    expect(html).toContain('data-key="claude:a"');
  });

  it('approval 카드는 강조 클래스', () => {
    expect(renderCards([view({ status: 'approval' })])).toContain('card approval');
  });

  it('HTML escape — topic의 태그가 그대로 출력되지 않음', () => {
    const html = renderCards([view({ topic: '<script>alert(1)</script>' })]);
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;script&gt;');
  });

  it('서브에이전트를 부모 카드 안에 상태 라벨과 escape된 key로 표시', () => {
    const child = view({
      key: 'codex:b"&', agent: 'codex', sessionId: 'b', status: 'approval',
      model: '<gpt>', topic: '<작업>',
      children: [view({ key: 'claude:grandchild' })],
    });
    const html = renderCards([view({ children: [child] })]);
    expect(html).toContain('class="subagent approval"');
    expect(html).toContain('data-key="codex:b&quot;&amp;"');
    expect(html).toContain('⚠ Needs approval · &lt;gpt&gt; · &lt;작업&gt;');
    expect(html).not.toContain('claude:grandchild'); // 1단계만 렌더
  });

  it('children 없는 카드는 서브에이전트 마크업을 만들지 않음', () => {
    expect(renderCards([view({})])).not.toContain('class="subagent');
  });

  it('빈 목록은 안내 문구', () => {
    expect(renderCards([])).toContain('No AI sessions detected');
  });

  it('주제 한 줄만: topic 우선, 없으면 터미널 이름 (중복 표시 없음)', () => {
    const both = renderCards([view({ topic: '사진 일괄 리사이즈', terminalName: '✳ 사진 일괄 리사이즈' })]);
    expect(both.match(/사진 일괄 리사이즈/g)).toHaveLength(1); // 한 번만
    const fallback = renderCards([view({ terminalName: 'zsh — 작업A' })]);
    expect(fallback).toContain('zsh — 작업A'); // topic 없으면 터미널 이름
  });

  it('shell에 새 터미널 버튼 + newTerminal 메시지 핸들러', () => {
    const html = renderShell('nonce123', 'vscode-resource:');
    expect(html).toContain('id="newTerm"');
    expect(html).toContain('＋ New Terminal');
    expect(html).toContain("command: 'newTerminal'");
  });

  it('활성 터미널의 세션 카드에 active 클래스', () => {
    const html = renderCards(
      [view({ key: 'claude:a', shellPid: 600 }), view({ key: 'claude:b', sessionId: 'b', shellPid: 700 })],
      600,
    );
    expect(html).toContain('idle active'); // shellPid 600 카드만
    expect(html.match(/ active"/g) ?? []).toHaveLength(1);
    expect(renderCards([view({ shellPid: 600 })])).not.toContain(' active"'); // 활성 정보 없으면 없음
  });
  it('세션 없는 일반 터미널은 하단 행으로 표시 — 클릭용 data-shellpid + 활성 하이라이트', () => {
    const html = renderCards([view({})], 600, [
      { name: 'zsh', shellPid: 600 }, { name: 'zsh (2)', shellPid: 700 },
    ]);
    expect(html).toContain('data-shellpid="600"');
    expect(html).toContain('zsh (2)');
    expect(html).toContain('term active'); // 활성 터미널 행 강조
    // 세션이 없어도 터미널이 있으면 empty 문구 대신 터미널 행
    const only = renderCards([], undefined, [{ name: 'zsh', shellPid: 800 }]);
    expect(only).not.toContain('No AI sessions detected');
    expect(only).toContain('data-shellpid="800"');
  });
});


describe('터미널 번호·답변 줄 (2026-09-02)', () => {
  it('3, 1, 2 순서로 등록돼도 상태·선택과 무관하게 번호순으로 표시한다', () => {
    const sessions = [
      view({ key: 'claude:three', shellPid: 333, status: 'idle' }),
      view({ key: 'codex:one', agent: 'codex', shellPid: 111, status: 'running' }),
      view({ key: 'codex:two', agent: 'codex', shellPid: 222, status: 'idle' }),
    ];
    const numbers = new Map([[111, 1], [222, 2], [333, 3]]);
    const badges = (html: string) => [...html.matchAll(/class="termno">#(\d+)/g)].map((m) => m[1]);
    expect(badges(renderCards(sessions, 222, [], numbers))).toEqual(['1', '2', '3']);
    sessions[0].status = 'approval';
    sessions[1].status = 'idle';
    expect(badges(renderCards(sessions, 333, [], numbers))).toEqual(['1', '2', '3']);
    expect(sessions.map((s) => s.shellPid)).toEqual([333, 111, 222]);
  });

  it('일반 터미널이 세션 카드로 바뀌어도 같은 번호 위치를 유지하고 외부 세션은 뒤에 둔다', () => {
    const numbers = new Map([[111, 1], [222, 2], [333, 3]]);
    const sessions = [view({ key: 'external' }), view({ shellPid: 333 })];
    const terminals = [{ shellPid: 222 }, { shellPid: 111 }];
    const before = renderCards(sessions, 111, terminals, numbers);
    const after = renderCards([...sessions, view({ shellPid: 111 })], 111, [terminals[0]], numbers);
    for (const html of [before, after]) {
      expect([...html.matchAll(/class="termno">#(\d+)/g)].map((m) => m[1])).toEqual(['1', '2', '3']);
      expect(html.indexOf('data-key="external"')).toBeGreaterThan(html.indexOf('#3'));
    }
  });

  it('termNo 맵이 카드와 터미널 행에 #n 배지를 붙인다', () => {
    const html = renderCards(
      [view({ shellPid: 111 })], undefined,
      [{ name: 'zsh', shellPid: 222 }],
      new Map([[111, 1], [222, 2]]),
    );
    expect(html).toContain('<span class="termno">#1</span>');
    expect(html).toContain('<span class="termno">#2</span> ▷ zsh');
  });

  it('lastReply 가 있으면 ↳ 줄, 빈 문자열이면 없음 + 이스케이프', () => {
    const w = renderCards([view({ lastReply: '<b>답변</b>' })], undefined, []);
    expect(w).toContain('↳ &lt;b&gt;답변&lt;/b&gt;');
    const wo = renderCards([view({ lastReply: '' })], undefined, []);
    expect(wo).not.toContain('↳');
  });
});

describe('tmux 칩 (2026-09-08)', () => {
  const ref = { session: 'cji-x', target: 'cji-x:@1.%1' };
  it('shellPid 없는 tmux 세션 카드는 #n 대신 tmux:<session> 칩', () => {
    const html = renderCards([view({ tmux: ref })]);
    expect(html).toContain('<span class="tmux" title="Not attached in this window — click to attach">tmux:cji-x</span>');
    expect(html).not.toContain('termno');
  });
  it('붙은 tmux 세션(shellPid 있음)은 평소처럼 #n', () => {
    const html = renderCards([view({ shellPid: 111, tmux: ref })], undefined, [], new Map([[111, 3]]));
    expect(html).toContain('<span class="termno">#3</span>');
    expect(html).not.toContain('class="tmux"');
  });
  it('세션 이름은 escape', () => {
    const html = renderCards([view({ tmux: { session: 'a<b', target: 'a<b:@1.%1' } })]);
    expect(html).toContain('tmux:a&lt;b');
  });
});

describe('세션 이름 줄 (0.5.1)', () => {
  it('nameSource user 면 고정 이름 줄, derived 면 없음, escape', () => {
    expect(renderCards([view({ name: 'xr-merch-0908', nameSource: 'user', topic: '마지막 질문' })]))
      .toContain('<div class="name">xr-merch-0908</div>');
    expect(renderCards([view({ name: 'cji-41', nameSource: 'derived' })])).not.toContain('class="name"');
    expect(renderCards([view({ name: 'a<b', nameSource: 'user' })])).toContain('<div class="name">a&lt;b</div>');
  });
});

describe('exited 카드 (0.5.3)', () => {
  it('exited 카드는 #n 을 달지 않는다 — 같은 pid 의 빈 터미널 행이 번호를 보여준다', () => {
    const termNo = new Map([[600, 3]]);
    const html = renderCards(
      [view({ status: 'exited', shellPid: 600, terminalName: 'zsh' })], undefined, [{ name: 'zsh', shellPid: 600 }], termNo,
    );
    expect(html.match(/#3/g)?.length ?? 0).toBe(1);
    expect(html).toContain('Exited');
    const alive = renderCards([view({ status: 'idle', shellPid: 600 })], undefined, [], termNo);
    expect(alive).toContain('#3');
  });
});

describe('후속 대기 카드 (0.6.0)', () => {
  const now = 10_000_000_000;
  it('기다린 시간과 확인함 버튼을 보이고, 이름은 접두어 없이 보인다', () => {
    const html = renderCards(
      [view({ status: 'idle', waitingSince: now - 185 * 60_000, name: '[대기] hr-portal-1216', nameSource: 'user' })],
      undefined, [], undefined, { now, namePrefix: '[대기]' },
    );
    expect(html).toContain('card idle waiting');
    expect(html).toContain('◆ Waiting for you · 3h 5m');
    expect(html).toMatch(/<button class="ack" data-ack="[^"]+"[^>]*>확인함<\/button>/);
    expect(html).toContain('<div class="name">hr-portal-1216</div>');
  });
  it('대기가 아니면 버튼이 없다. 훅이 되돌린 이름(hook)도 이름 줄로 보인다', () => {
    const html = renderCards([view({ status: 'idle', name: 'a-1', nameSource: 'hook' })]);
    expect(html).toContain('○ Idle');
    expect(html).not.toContain('data-ack');
    expect(html).toContain('<div class="name">a-1</div>');
  });
  it('버튼 클릭은 카드 포커스보다 먼저 처리된다', () => {
    const shell = renderShell('n', 'csp');
    expect(shell.indexOf("closest('[data-ack]')")).toBeGreaterThan(0);
    expect(shell.indexOf("closest('[data-ack]')")).toBeLessThan(shell.indexOf("closest('[data-key]')"));
  });
});
