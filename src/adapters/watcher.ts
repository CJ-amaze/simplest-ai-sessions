import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { applyClaudeLine, claudeFields, newClaudeAccum, recoverFollowUp } from './claude';
import { applyCodexLine, codexFields, newCodexAccum } from './codex';
import type { TailReader } from '../tail';
import type { AgentKind, SessionFields, SessionPatch } from '../types';
import type { ClaudeAccum } from './claude';
import type { CodexAccum } from './codex';

export const RECENT_WINDOW_MS = 24 * 3600_000;
export const BOOTSTRAP_BYTES = 256 * 1024;
// resume 된 세션은 transcript 끝에 attachment·ledger 메타가 수백 KB 붙어 마지막 assistant 라인(모델·usage)이
// 기본 창 밖에 놓인다(2026-11-19 실측 268~463 KB) → 못 찾으면 창을 단계적으로 넓혀 다시 읽는다.
// 상한 16 MiB — transcript 는 GB 단위까지 커지므로 전체 읽기는 하지 않는다.
export const BOOTSTRAP_WINDOWS = [BOOTSTRAP_BYTES, 2 * 1024 * 1024, 16 * 1024 * 1024];

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

export interface AdapterSpec {
  agent: AgentKind;
  listFiles(): Promise<string[]>;
  sessionIdFromPath(p: string): string | null;
  createAccum(): unknown;
  applyLine(acc: unknown, line: string): boolean;
  /** 턴/승인 신호는 라인 자체 timestamp로 필드화 — 부트스트랩 replay에서도 실제 시각이
   *  보존되므로(과거 승인은 TTL로 소멸, 진행 중 턴은 복원) 별도 소거가 필요 없음 */
  toFields(acc: unknown, eventTime: number): SessionFields;
  /** 있으면 tail 부트스트랩(BOOTSTRAP_WINDOWS) 대상 — false 를 돌려주면 더 넓은 창으로 다시 읽는다. 없으면 처음부터 전부 읽는다 */
  bootstrapSatisfied?(acc: unknown): boolean;
  /** 부트스트랩 창 밖의 후속 대기 정보 복구 — accum 의 그 필드만 고친다. 바뀐 게 있으면 true */
  recoverFollowUp?(acc: unknown, filePath: string): Promise<boolean>;
}

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * 세션 id 로 Claude transcript 경로 찾기 — 살아 있지만 24시간 넘게 기록이 없는 세션은 listFiles 에 안 잡혀
 * 플레이스홀더 카드로 떨어진다. 네이티브 바인딩의 sessionId 로 직접 찾아 trackFiles 에 넘긴다.
 */
export async function findClaudeTranscript(
  sessionId: string, root = join(homedir(), '.claude', 'projects'),
): Promise<string | undefined> {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const dirs = await fs.readdir(root).catch(() => []);
  for (const d of dirs) {
    const p = join(root, d, `${sessionId}.jsonl`);
    const st = await fs.stat(p).catch(() => null);
    if (st?.isFile()) return p;
  }
  return undefined;
}

async function recentFiles(dir: string, filter: (name: string) => boolean): Promise<string[]> {
  const entries = await fs.readdir(dir).catch(() => []);
  const out: string[] = [];
  const cutoff = Date.now() - RECENT_WINDOW_MS;
  for (const name of entries) {
    if (!filter(name)) continue;
    const p = join(dir, name);
    const st = await fs.stat(p).catch(() => null);
    if (st?.isFile() && st.mtimeMs > cutoff) out.push(p);
  }
  return out;
}

export function claudeSpec(root = join(homedir(), '.claude', 'projects')): AdapterSpec {
  return {
    agent: 'claude',
    async listFiles() {
      const dirs = await fs.readdir(root).catch(() => []);
      const out: string[] = [];
      for (const d of dirs) {
        out.push(...(await recentFiles(join(root, d), (n) => n.endsWith('.jsonl'))));
      }
      return out;
    },
    sessionIdFromPath(p) {
      const m = basename(p).match(UUID_RE);
      return m ? m[1] : null;
    },
    createAccum: newClaudeAccum,
    applyLine: (acc, line) => applyClaudeLine(acc as ClaudeAccum, line),
    bootstrapSatisfied: (acc) => (acc as ClaudeAccum).model !== undefined && (acc as ClaudeAccum).usageSeen === true,
    recoverFollowUp: (acc, filePath) => recoverFollowUp(acc as ClaudeAccum, filePath),
    toFields(acc) {
      const a = acc as ClaudeAccum;
      const fields = claudeFields(a);
      // 턴 열림 증거 중 최신 시각: 사용자 프롬프트 or 미완결 tool_use (긴 턴에서 프롬프트가
      // 부트스트랩 창 밖으로 밀려나도 tail의 미완결 tool_use가 턴을 복원함)
      const pendingAt = a.pendingTools.size > 0 ? a.lastToolUseAt : undefined;
      const t = Math.max(a.lastPromptAt ?? 0, pendingAt ?? 0);
      fields.turnStartedAt = t > 0 ? t : undefined;
      fields.lastWorkAt = a.lastWorkAt;
      fields.stoppedAt = a.lastInterruptAt; // Esc 중단 = 턴 종료 (Stop 훅 미발화 보완)
      return fields;
    },
  };
}

export function codexSpec(root = join(homedir(), '.codex', 'sessions')): AdapterSpec {
  return {
    agent: 'codex',
    async listFiles() {
      // 오늘 + 어제 날짜 디렉토리만 스캔 (YYYY/MM/DD)
      const out: string[] = [];
      for (const daysAgo of [0, 1]) {
        const d = new Date(Date.now() - daysAgo * 86_400_000);
        const dir = join(root, String(d.getFullYear()),
          String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
        out.push(...(await recentFiles(dir, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'))));
      }
      return out;
    },
    sessionIdFromPath(p) {
      const m = basename(p).match(UUID_RE);
      return m ? m[1] : null;
    },
    createAccum: newCodexAccum,
    applyLine: (acc, line) => applyCodexLine(acc as CodexAccum, line),
    toFields(acc) {
      const a = acc as CodexAccum;
      const fields: SessionFields = codexFields(a);
      // 라인 timestamp 그대로 — 배치 내 complete→started 순서도 실제 시각으로 판별되고
      // (stoppedAt < turnStartedAt → 턴 열림), 과거 approval은 status의 TTL·활동 가드가 걸러냄
      fields.turnStartedAt = a.turnStartedAtMs;
      fields.stoppedAt = a.turnCompletedAtMs;
      fields.approvalAt = a.approvalAtMs;
      fields.lastWorkAt = a.lastWorkAt;
      fields.lastHumanAt = a.turnStartedAtMs; // codex 는 턴을 여는 쪽이 늘 사람이다(exec 는 followup.ts 가 뺀다)
      fields.lastReplyAt = a.lastReplyAtMs;
      return fields;
    },
  };
}

export class AdapterWatcher {
  private accums = new Map<string, unknown>();
  private discoveredFiles = new Set<string>();

  trackFiles(files: Iterable<string>): void {
    for (const file of files) this.discoveredFiles.add(file);
  }

  constructor(
    private spec: AdapterSpec,
    private tail: TailReader,
    private onPatch: (p: SessionPatch) => void,
  ) {}

  /** 추적 중인 파일의 후속 대기 정보를 앞부분에서 복구해 patch 로 내보낸다 */
  async recoverFollowUp(filePath: string): Promise<void> {
    const acc = this.accums.get(filePath);
    const sessionId = this.spec.sessionIdFromPath(filePath);
    if (!acc || !sessionId || !this.spec.recoverFollowUp) return;
    if (!(await this.spec.recoverFollowUp(acc, filePath)) || this.accums.get(filePath) !== acc) return;
    const { lastHumanAt, lastReplyAt } = this.spec.toFields(acc, 0);
    this.onPatch({ agent: this.spec.agent, sessionId, filePath, fields: { lastHumanAt, lastReplyAt } });
  }

  async scan(now: number): Promise<void> {
    const discovered = new Set(this.discoveredFiles);
    this.discoveredFiles.clear();
    const files = [...new Set([...await this.spec.listFiles(), ...discovered])];
    // listFiles()가 스캔 범위(codex: 오늘+어제 디렉토리)를 벗어나도, 이미 추적 중이던 파일은
    // 디스크에 남아있는 한 계속 스캔 대상에 포함 — 장기 세션이 tail에서 이탈하지 않도록 (F4)
    const seen = new Set(files);
    for (const tracked of [...this.accums.keys()]) {
      if (seen.has(tracked)) continue;
      const st = await fs.stat(tracked).catch(() => null);
      if (st) {
        files.push(tracked);
      } else {
        // 파일이 사라짐 — 추적 상태 정리
        this.accums.delete(tracked);
        this.tail.forget(tracked);
      }
    }
    for (const f of files) {
      const sid = this.spec.sessionIdFromPath(f);
      if (!sid) continue;
      const isNew = !this.accums.has(f);
      if (isNew) this.accums.set(f, this.spec.createAccum());
      // Codex writes model/turn_context only at turn boundaries. Replaying just
      // the last 256 KiB loses both the model and open turn on long sessions.
      // Stream the initial history so memory stays bounded to individual lines.
      let changed = false;
      let lineCount = 0;
      let reset = false;
      const read = async (bootstrapBytes: number | undefined): Promise<void> => {
        const r = await this.tail.readNewLines(f, {
          bootstrapBytes,
          onReset: () => this.accums.set(f, this.spec.createAccum()),
          onLine: (line) => {
            lineCount++;
            changed = this.spec.applyLine(this.accums.get(f)!, line) || changed;
          },
        });
        reset = reset || r.reset;
      };
      const satisfied = this.spec.bootstrapSatisfied;
      if (!satisfied) {
        await read(undefined);
      } else if (!isNew) {
        await read(BOOTSTRAP_BYTES); // 이미 추적 중 — offset 이 있어 창 크기는 쓰이지 않는다
      } else {
        // 새 파일: 창을 넓혀 가며 모델·usage 가 잡힐 때까지. 다시 읽을 땐 tail 상태·accum 을 버려 이중 합산 없음
        for (const window of BOOTSTRAP_WINDOWS) {
          this.tail.forget(f);
          this.accums.set(f, this.spec.createAccum());
          changed = false;
          lineCount = 0;
          await read(window);
          if (satisfied(this.accums.get(f)!)) break;
          // 읽은 뒤의 크기로 판정 — 읽는 사이 파일이 커졌으면 "처음부터 읽었다"고 단정하지 않는다
          const size = (await fs.stat(f).catch(() => null))?.size ?? 0;
          if (window >= size) break;
        }
      }
      const st = await fs.stat(f).catch(() => null);
      const eventTime = st?.mtimeMs ?? now;
      const acc = this.accums.get(f)!;
      // A client may resume an unchanged rollout whose old card was removed.
      // Explicit process discovery republishes it even without a new log line.
      if (!changed && !isNew && !reset && !discovered.has(f)) {
        // 파서가 모르는 라인이라도 append 자체는 활동 신호 — 최소 patch로 lastActivityAt만 갱신
        // (완전 무음이면 running 세션이 idle로 오판됨)
        if (lineCount > 0) {
          this.onPatch({
            agent: this.spec.agent, sessionId: sid, filePath: f, fields: { lastActivityAt: eventTime },
          });
        }
        continue;
      }
      this.onPatch({
        agent: this.spec.agent,
        sessionId: sid,
        filePath: f,
        fields: { ...this.spec.toFields(acc, eventTime), lastActivityAt: eventTime },
      });
    }
  }
}
