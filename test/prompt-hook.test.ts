import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readAck, writeAck, writeFollowUpConfig } from '../src/ack';

const script = join(__dirname, '../resources/agent-monitor-prompt.pl');

async function setup(o: { prefix?: string; config?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "sas home'"));
  const dir = join(home, '.vscode-agent-monitor');
  if (o.config !== false) await writeFollowUpConfig(o.prefix ?? '[대기]', ['cji-main'], dir);
  mkdirSync(join(home, '.claude/sessions'), { recursive: true });
  writeFileSync(join(home, '.claude/sessions/1.json'), JSON.stringify({ sessionId: 'main-id', tmux: 'cji-main:@1.%1' }));
  writeFileSync(join(home, '.claude/sessions/2.json'), '{broken');
  writeFileSync(join(home, '.claude/sessions/3.json'), JSON.stringify({ sessionId: 's1', tmux: 'cji-demo:@2.%2' }));
  const run = (prompt: string, title = '[대기] demo-1', session_id = 's1', raw?: string): Record<string, unknown> | null => {
    const out = execFileSync(script, {
      input: raw ?? JSON.stringify({ session_id, prompt, session_title: title }), env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
    });
    return out ? JSON.parse(out) : null;
  };
  return { run, ack: join(dir, 'ack/s1') };
}
const title = (t: string) => ({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', sessionTitle: t } });

describe('agent-monitor-prompt.pl', () => {
  it("'확인함' 한 단어면 막고 확인 시각을 적는다(앞뒤 공백 허용)", async () => {
    const { run, ack } = await setup();
    const before = Date.now();
    expect(run('확인함 \n')).toMatchObject({ decision: 'block' });
    const [ms, how] = readFileSync(ack, 'utf8').trim().split(' ');
    const at = Number(ms);
    expect(how).toBe('typed');
    expect(await readAck('s1', join(ack, '..'))).toEqual({ at, typed: true });
    expect(at).toBeGreaterThanOrEqual(before - 1);
    expect(at).toBeLessThanOrEqual(Date.now() + 1);
    expect(run('확인함', 'demo-1')).toMatchObject({ decision: 'block' }); // 접두어가 아직 안 붙었어도
  });

  it.each(['확인', '확인함.', '확인함 다음은 배포해', '이거 확인함?', '확인함\n그리고 커밋'])('평소대로 전달하고 접두어만 뗀다: %s', async (p) => {
    const { run, ack } = await setup();
    expect(run(p)).toEqual(title('demo-1'));
    expect(run(p, 'demo-1')).toBeNull();
    expect(existsSync(ack)).toBe(false);
  });

  it('다른 세션 메시지·백그라운드 완료는 접두어를 떼지 않는다', async () => {
    const { run } = await setup();
    expect(run('<cross-session-message from="uds:/tmp/x">hi</cross-session-message>')).toBeNull();
    expect(run('<task-notification>done')).toBeNull();
  });

  it('이름 바꾸는 명령에 글자가 섞여 제출되면 모델에 보내지 않는다', async () => {
    const { run } = await setup();
    expect(run('ㅎ/rename [대기] demo-1')).toMatchObject({ decision: 'block' });
    expect(run('ㅎ/rename demo-1')).toMatchObject({ decision: 'block' }); // 접두어를 떼던 중
    for (const q of ['/rename 은 어떻게 써?', '왜 /rename [대기] demo-1 이 안 돼?', '왜 /rename [대기] demo-1', 'a/rename 다른이름']) {
      expect(run(q, 'demo-1')).toBeNull();
    }
  });

  it('관제 세션에서는 확인함도 그대로 전달한다', async () => {
    const { run } = await setup();
    expect(run('확인함', 'main-1223', 'main-id')).toBeNull();
    expect(run('확인함', 'main-1223', 'unknown-id')).toBeNull(); // 어느 세션인지 모르면 막지 않는다
  });

  it('설정이 없거나 접두어가 비었거나 입력이 깨졌으면 아무것도 하지 않는다', async () => {
    expect((await setup({ config: false })).run('확인함')).toBeNull();
    expect((await setup({ prefix: '' })).run('확인함')).toBeNull();
    expect((await setup()).run('', '', '', 'not json')).toBeNull();
    expect((await setup()).run('확인함', '[대기] x', '../../etc')).toBeNull();
  });

  it('카드 버튼으로 적은 확인은 typed 가 아니다', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ack-'));
    await writeAck('s9', 123, dir);
    expect(await readAck('s9', dir)).toEqual({ at: 123, typed: false });
    expect(await readAck('none', dir)).toBeUndefined();
  });
});
