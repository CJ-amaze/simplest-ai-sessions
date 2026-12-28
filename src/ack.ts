/**
 * 「확인함」 기록과 훅 설정 파일. 버튼(확장)과 확인함 전송(prompt-hook.pl)이 같은 파일을 쓴다 —
 * ~/.vscode-agent-monitor/ack/<sessionId> 에 ms epoch 한 줄(확인함을 쳐서 보낸 것이면 뒤에 " typed"). 재시작해도 남는다.
 */
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ACK_WORD } from './followup';
import { EVENTS_DIR } from './hooks/events';

const SESSION_ID_RE = /^[0-9A-Za-z-]+$/;
const KEEP_MS = 60 * 86_400_000;

async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, content);
  await fs.rename(tmp, file);
}

export async function writeAck(sessionId: string, at: number, dir = join(EVENTS_DIR, 'ack')): Promise<void> {
  if (!SESSION_ID_RE.test(sessionId)) return;
  await fs.mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, sessionId), `${at}\n`);
}

export async function readAck(sessionId: string, dir = join(EVENTS_DIR, 'ack')): Promise<{ at: number; typed: boolean } | undefined> {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const [ms, how] = (await fs.readFile(join(dir, sessionId), 'utf8').catch(() => '')).trim().split(' ');
  const at = Number(ms);
  return Number.isFinite(at) && at > 0 ? { at, typed: how === 'typed' } : undefined;
}

export async function pruneAcks(now: number, dir = join(EVENTS_DIR, 'ack')): Promise<void> {
  for (const name of await fs.readdir(dir).catch(() => [])) {
    const p = join(dir, name);
    const st = await fs.stat(p).catch(() => null);
    if (st && now - st.mtimeMs > KEEP_MS) await fs.unlink(p).catch(() => undefined);
  }
}

/** 훅이 읽는 설정 — 전부 VS Code 설정에서 나온 값이라 창이 여럿이어도 내용이 같다. 접두어가 비면 훅은 아무 일도 안 한다 */
export async function writeFollowUpConfig(prefix: string, excludeTmux: string[], dir = EVENTS_DIR): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, 'followup.json'), JSON.stringify({ prefix, ackWord: ACK_WORD, excludeTmux }));
}
