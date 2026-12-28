/**
 * 후속 대기 — "답이 왔는데 사람이 아직 다음 일을 안 시킨 세션" 판정과 세션 이름 접두어 규칙. vscode·파일 의존 없음.
 * 사람이 한 일(lastHumanAt)과 사람에게 온 답(lastReplyAt)의 시각은 어댑터가 transcript 에서 뽑는다 —
 * 다른 세션이 보낸 메시지(peer)에 대한 답은 lastReplyAt 에 넣지 않는다.
 */
import type { NativeStatus, Status } from './types';

/** 이 한 단어만 보내면 훅이 모델을 돌리지 않고 표시를 끈다. 버튼 글자도 같은 말 */
export const ACK_WORD = '확인함';

export interface FollowUpInput {
  status: Status;
  processAlive?: boolean;
  nativeStatus?: NativeStatus;
  sessionSource?: string;
  lastHumanAt?: number;
  lastReplyAt?: number;
  lastWorkAt?: number;
  ackAt?: number;
}

/** 대기 중이면 기다리기 시작한 시각(답이 온 시각), 아니면 undefined */
export function waitingSince(s: FollowUpInput): number | undefined {
  // 프로세스가 확인된 세션만 — VS Code 를 켠 직후엔 이미 닫은 세션의 기록도 잠깐 idle 로 잡힌다
  if (s.status !== 'idle' || s.processAlive !== true || s.sessionSource === 'exec') return undefined;
  // shell — 백그라운드 명령이 아직 돈다. 끝나면 새 답이 오고 그때 대기가 된다
  if (s.nativeStatus === 'busy' || s.nativeStatus === 'shell') return undefined;
  const at = s.nativeStatus === 'waiting'
    ? s.lastWorkAt ?? s.lastReplyAt // 질문 창을 띄웠다 — 누가 시킨 턴이든 사람이 답해야 한다
    : s.lastHumanAt !== undefined && s.lastReplyAt !== undefined && s.lastReplyAt > s.lastHumanAt
      ? s.lastReplyAt : undefined;
  if (at === undefined || (s.ackAt !== undefined && s.ackAt >= at)) return undefined;
  return at;
}

export function fmtWait(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h}h ${min % 60}m` : `${h}h`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h / 24}d`;
}

export function stripPrefix(name: string, prefix: string): string {
  let out = name;
  while (prefix && out.startsWith(`${prefix} `)) out = out.slice(prefix.length).trimStart(); // 공백까지 맞아야 접두어다
  return out;
}

export function desiredName(name: string, waiting: boolean, prefix: string): string {
  const base = stripPrefix(name, prefix);
  return waiting && prefix ? `${prefix} ${base}` : base;
}
