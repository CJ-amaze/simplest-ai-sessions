/**
 * 세션 이름 접두어 — 후속 대기 중인 Claude 세션의 이름 앞에 "[대기]" 를 붙이고 뗀다(claude.ai·폰 목록에서도 보이게).
 * 도는 세션의 이름을 밖에서 바꾸는 공식 명령이 없어 tmux 로 `/rename` 을 친다. 그래서 규칙은 하나다:
 * **입력창이 확실히 비어 있을 때만 친다.** 애매하면 아무것도 안 하고 다음 pass 로 미룬다.
 * 다음 요청을 보낸 순간의 접두어 제거는 여기가 아니라 prompt-hook.pl 이 한다(그때 세션은 이미 busy).
 */
import { execFile } from 'node:child_process';
import { ACK_WORD, desiredName } from './followup';
import type { InputBox } from './inputbox';
import type { NameSource, NativeStatus, SessionView } from './types';

/** 답이 온 직후 이어서 치는 경우가 많다 — 붙이기는 이만큼 기다렸다가 */
export const MARK_DELAY_MS = 5_000;
/** tmux 클라이언트에 마지막 키 입력이 있은 지 이만큼 지나야 친다 */
export const QUIET_MS = 3_000;
export const CONFIRM_MS = 5_000;
export const MAX_FAILURES = 3;
const RESIDUE_MS = 10 * 60_000;
/** tmux 명령 문자열에 그대로 넣는다 — 따옴표·`;`·`#`·`$` 가 든 이름은 건드리지 않는다 */
const SAFE_NAME = /^[\p{L}\p{N} ._()[\]-]+$/u;

export interface RenamerDeps {
  /** tmux 실행 — 실패하면 undefined */
  tmux(args: string[]): Promise<string | undefined>;
  /** 세션 파일을 지금 다시 읽는다 (매핑 pass 는 5초 주기라 보내기 직전 판단엔 늦다) */
  readNative(pid: number): Promise<{ sessionId: string; status?: NativeStatus; name?: string; nameSource?: NameSource } | undefined>;
  /** 이 프로세스가 터미널의 전경에 있으면 그 tty 이름(ttys012), 아니면 undefined */
  foregroundTty(pid: number): Promise<string | undefined>;
  readInputBox(screen: string, cursor: { x: number; y: number }): InputBox;
  log(msg: string): void;
  now?(): number;
}

export function foregroundTty(pid: number): Promise<string | undefined> {
  return new Promise((resolve) => execFile('ps', ['-o', 'pgid=,tpgid=,tty=', '-p', String(pid)], { timeout: 2_000 }, (err, out) => {
    const [pgid, tpgid, tty] = err ? [] : out.trim().split(/\s+/);
    resolve(pgid !== undefined && pgid === tpgid ? tty : undefined);
  }));
}

interface Progress { desired: string; since: number; sentAt?: number; failures: number }

export class NamePrefixer {
  private progress = new Map<string, Progress>();

  constructor(private deps: RenamerDeps) {}

  async pass(views: ReadonlyArray<SessionView>, prefix: string, excluded: (v: SessionView) => boolean): Promise<void> {
    const seen = new Set<string>();
    if (prefix) {
      for (const v of views) {
        if (v.agent !== 'claude' || v.status === 'exited' || v.pid === undefined || !v.tmux || excluded(v)) continue;
        seen.add(v.key);
        await this.step(v, prefix).catch((e) => this.deps.log(`rename ${v.name}: ${String(e).slice(0, 120)}`));
      }
    }
    for (const key of this.progress.keys()) if (!seen.has(key)) this.progress.delete(key);
  }

  private async step(v: SessionView, prefix: string): Promise<void> {
    const now = this.deps.now?.() ?? Date.now();
    const native = await this.deps.readNative(v.pid!);
    // 자동 이름(derived)은 건드리지 않는다 — /rename 하면 사람이 지은 이름으로 굳는다
    if (!native?.name || native.sessionId !== v.sessionId || native.nameSource === 'derived') return;
    const waiting = v.waitingSince !== undefined;
    const desired = desiredName(native.name, waiting, prefix);
    let p = this.progress.get(v.key);
    if (!p || p.desired !== desired) {
      p = { desired, since: now, failures: 0 };
      this.progress.set(v.key, p);
    }
    if (native.name === desired) {
      if (p.sentAt !== undefined) this.deps.log(`rename 됨: ${desired}`);
      p.sentAt = undefined;
      p.failures = 0;
      return;
    }
    if (p.sentAt !== undefined) {
      if (now - p.sentAt < CONFIRM_MS) return;
      p.sentAt = undefined;
      p.failures++;
      this.deps.log(`rename 확인 안 됨(${p.failures}/${MAX_FAILURES}): ${desired}`);
    }
    if (p.failures >= MAX_FAILURES || native.status !== 'idle' || !SAFE_NAME.test(desired)) return;
    if (waiting && now - p.since < MARK_DELAY_MS) return;

    const pane = v.tmux!.target.match(/\.(%\d+)$/)?.[1];
    if (!pane) return;
    const pos = (await this.deps.tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode} #{cursor_x} #{cursor_y} #{session_id} #{pane_tty}']))
      ?.trim().match(/^(\d+) (\d+) (\d+) (\$\d+) \/dev\/(\S+)$/);
    if (!pos || pos[1] !== '0') return; // 복사 모드(스크롤 중)
    if (await this.deps.foregroundTty(v.pid!) !== pos[5]) return; // 뒤로 보낸 claude·다른 칸 — 지금 이 칸의 입력을 받는 게 아니다
    const clients = await this.deps.tmux(['list-clients', '-t', pos[4], '-F', '#{client_activity}']);
    if (clients === undefined) return;
    if (clients.split('\n').some((l) => l && now - Number(l) * 1000 < QUIET_MS)) return;
    const screen = await this.deps.tmux(['capture-pane', '-e', '-p', '-t', pane]);
    if (screen === undefined) return;
    const cursor = { x: Number(pos[2]), y: Number(pos[3]) };
    const box = this.deps.readInputBox(screen, cursor);

    // 터미널에서 친 '확인함' 은 훅이 막은 뒤 입력창에 남는다 — 그것만 지우고, 이름은 빈 칸이 된 다음 pass 에.
    // 카드 버튼으로 확인한 세션의 글은 아직 안 보낸 것이므로 두고 기다린다
    const residue = !waiting && box.kind === 'text' && box.text === ACK_WORD && v.ackTyped === true
      && v.ackAt !== undefined && now - v.ackAt < RESIDUE_MS;
    if (box.kind !== 'empty' && !residue) return;
    const keys = residue
      ? `send-keys -t ${pane} C-u`
      : `send-keys -t ${pane} -l '/rename ${desired}' ; send-keys -t ${pane} Enter`;
    // 화면을 읽은 뒤 글자가 들어왔으면 커서가 움직여 있다 → 조건 검사와 입력을 tmux 한 명령으로 묶어 그 틈을 없앤다.
    // 동기화된 칸(synchronize-panes)은 입력이 옆 칸에도 들어가므로 치지 않는다
    const still = `#{&&:#{==:#{pane_in_mode}#{pane_synchronized},00},#{&&:#{==:#{cursor_x},${cursor.x}},#{==:#{cursor_y},${cursor.y}}}}`;
    if (await this.deps.tmux(['if-shell', '-F', '-t', pane, still, keys]) === undefined) return;
    if (!residue) p.sentAt = now;
  }
}
