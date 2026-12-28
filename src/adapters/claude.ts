import { createReadStream, promises as fs } from 'node:fs';
import { createInterface } from 'node:readline';
import { estimateClaudeCostUsd, lookupModel } from '../models';
import type { SessionFields } from '../types';

const TOPIC_MAX = 60;

export interface ClaudeAccum {
  model?: string;
  mode?: string;
  sessionMode?: string;     // 세션 모드 라인(type:"mode") — normal/ultracode 등
  aiTitle?: string;
  lastPrompt?: string;
  lastReply?: string;
  cwd?: string;
  launchCwd?: string;
  gitBranch?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  contextTokens: number;
  // 마지막 사용자 프롬프트의 "라인 자체 timestamp" (ms) — 스캔/부트스트랩 시점과 무관한
  // 실제 시각이므로 확장 리로드 후에도 진행 중인 턴이 복원됨
  lastPromptAt?: number;
  // 미완결 tool_use 추적 — 긴 턴에서는 프롬프트 라인이 부트스트랩 창(256KB) 밖으로 밀려나므로,
  // tail에 항상 남는 "결과가 아직 없는 tool_use"가 턴 열림의 두 번째 증거가 된다
  pendingTools: Set<string>;
  lastToolUseAt?: number;
  // 실작업 라인(assistant/tool_result/프롬프트)의 마지막 timestamp — running 판정 전용.
  // system/ai-title 등 메타 기록은 여기 반영하지 않는다 (턴 종료 후 늦게 와도 "작업 중" 오판 방지)
  lastWorkAt?: number;
  // Esc 중단 마커("[Request interrupted ...]") — Stop 훅이 발화하지 않는 턴 종료 신호
  lastInterruptAt?: number;
  // usage 레코드를 한 번이라도 읽었는가 — 부트스트랩 창 확장의 종료 조건 (합계 0 도 유효하므로 별도 플래그)
  usageSeen?: boolean;
  // 후속 대기 판정(followup.ts): 지금 턴을 누가 열었나, 사람이 마지막으로 한 일, 사람에게 온 마지막 답
  turnFrom?: TurnFrom;
  lastHumanAt?: number;
  lastReplyAt?: number;
}

/** human = 사람(원격 포함), peer = 다른 세션, other = 사람이 시킨 일의 후속(백그라운드 완료 등) */
export type TurnFrom = 'human' | 'peer' | 'other';

export function newClaudeAccum(): ClaudeAccum {
  return {
    input: 0, output: 0, cacheRead: 0, cacheCreate: 0, contextTokens: 0, pendingTools: new Set(),
  };
}

export function applyClaudeLine(acc: ClaudeAccum, line: string): boolean {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(line);
  } catch {
    return false;
  }
  if (!d || typeof d !== 'object') return false;
  let changed = applyFollowUp(acc, d);

  if (d.type === 'ai-title' && typeof d.aiTitle === 'string') {
    acc.aiTitle = d.aiTitle;
    changed = true;
  } else if (d.type === 'last-prompt' && typeof d.lastPrompt === 'string') {
    // topic 이 이제 이 값을 우선하므로(최신 질의 요약) 실프롬프트 필터를 여기도 건다 —
    // 빈 값·커맨드 에코·중단 마커가 요약을 덮으면 안 된다.
    const t = d.lastPrompt.trimStart();
    if (t.trim() !== '' && !LOCAL_CMD_PREFIXES.some((x) => t.startsWith(x))
        && !t.startsWith('[Request interrupted')) {
      acc.lastPrompt = d.lastPrompt;
      changed = true;
    }
  } else if (d.type === 'permission-mode' && typeof d.permissionMode === 'string') {
    acc.mode = d.permissionMode;
    changed = true;
  } else if (d.type === 'mode' && typeof d.mode === 'string') {
    // 'normal'은 항상 기록되는 내부 기본값 — 사용자에게 의미 있는 값만 보관
    // (현 버전 transcript엔 effort/ultracode가 기록되지 않음; 기록되기 시작하면 자동 표시)
    acc.sessionMode = d.mode === 'normal' ? undefined : d.mode;
    changed = true;
  }

  if (typeof d.cwd === 'string') {
    acc.cwd = d.cwd;
    // 처음 본 cwd = 시작 디렉토리 근사 — 프로세스 OS cwd 매칭용 (세션 내부 cd에 불변)
    if (acc.launchCwd === undefined) acc.launchCwd = d.cwd;
    changed = true;
  }
  if (typeof d.gitBranch === 'string') { acc.gitBranch = d.gitBranch; changed = true; }

  const msg = d.message as Record<string, unknown> | undefined;
  if (msg && typeof msg === 'object') {
    const content = msg.content;
    const items = Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
    const ts = typeof d.timestamp === 'string' ? Date.parse(d.timestamp) : NaN;
    const hasToolResult = items.some((item) =>
      item !== null && typeof item === 'object' && item.type === 'tool_result');
    // Esc 중단 마커 — Stop 훅이 발화하지 않는 턴 종료. 프롬프트/작업으로 오인 금지
    const isInterrupt = d.type === 'user' && firstText(content).startsWith('[Request interrupted');
    if (isInterrupt && !Number.isNaN(ts)) {
      acc.lastInterruptAt = ts;
      changed = true;
    }
    const isPrompt =
      d.type === 'user' &&
      d.isMeta !== true &&
      !isInterrupt &&
      (typeof content === 'string' || (Array.isArray(content) && !hasToolResult)) &&
      !isLocalCommandEcho(content);
    // 실작업 증거 = assistant 라인 / tool_result 회신 / 진짜 프롬프트
    // (isMeta·커맨드 에코·중단 마커 user 라인은 작업이 아님 — running 오판 방지)
    if (
      !Number.isNaN(ts) &&
      (d.type === 'assistant' || (d.type === 'user' && !isInterrupt && (hasToolResult || isPrompt)))
    ) {
      acc.lastWorkAt = ts;
      changed = true;
    }
    if (isPrompt) {
      // 요약은 "마지막 질의응답"을 따라간다: 프롬프트 텍스트를 여기서 직접 갱신하고
      // (last-prompt 레코드를 기다리지 않는다 — ts 유효성과도 무관), 이전 턴의 답변은
      // 지운다. 안 지우면 새 질문 옆에 옛 답변이 짝지어 보인다 (codex 리뷰).
      const promptText = firstText(content);
      if (promptText.trim() !== '') {
        acc.lastPrompt = promptText;
        acc.lastReply = '';
        changed = true;
      }
      if (!Number.isNaN(ts)) {
        acc.lastPromptAt = ts;
        changed = true;
      }
    }
    if (d.type === 'assistant') {
      // firstText 는 "첫 text 블록"이라 빈 블록에 걸릴 수 있다 — 답변은 비어있지 않은
      // 첫 text 만 취한다. thinking/tool_use 만 있는 메시지는 답변을 덮지 않는다.
      const replyText = items.find((item) =>
        item !== null && typeof item === 'object' && item.type === 'text'
        && typeof item.text === 'string' && (item.text as string).trim() !== '');
      if (replyText) {
        acc.lastReply = (replyText.text as string).trimStart();
        changed = true;
      }
    }
    if (d.type === 'assistant' && !Number.isNaN(ts)) {
      for (const item of items) {
        if (item && item.type === 'tool_use' && typeof item.id === 'string') {
          acc.pendingTools.add(item.id);
          acc.lastToolUseAt = ts;
          changed = true;
          // 결과가 영영 안 오는 id(중단 등)가 무한히 쌓이지 않도록 상한
          if (acc.pendingTools.size > 64) {
            acc.pendingTools.delete(acc.pendingTools.values().next().value!);
          }
        }
      }
    }
    if (d.type === 'user') {
      for (const item of items) {
        if (item && item.type === 'tool_result' && typeof item.tool_use_id === 'string') {
          if (acc.pendingTools.delete(item.tool_use_id)) changed = true;
        }
      }
    }
    if (typeof msg.model === 'string') { acc.model = msg.model; changed = true; }
    const u = msg.usage as Record<string, number> | undefined;
    if (u && typeof u === 'object') {
      const inp = u.input_tokens ?? 0;
      const out = u.output_tokens ?? 0;
      const cr = u.cache_read_input_tokens ?? 0;
      const cc = u.cache_creation_input_tokens ?? 0;
      acc.input += inp;
      acc.output += out;
      acc.cacheRead += cr;
      acc.cacheCreate += cc;
      acc.contextTokens = inp + cr + cc + out;
      acc.usageSeen = true;
      changed = true;
    }
  }
  return changed;
}

/** 턴을 여는 줄이면 누가 열었는지. 메타·도구 결과·요약 줄은 출처가 없으므로 undefined(턴 출처를 바꾸지 않는다) */
function turnOpener(d: Record<string, unknown>): TurnFrom | undefined {
  if (d.type === 'attachment') {
    // 턴이 도는 중에 사람이 보낸 글 — 이 턴의 답은 사람에게 가는 답이 된다
    const a = d.attachment as { type?: string; origin?: { kind?: string } } | undefined;
    return a?.type === 'queued_command' && a.origin?.kind === 'human' ? 'human' : undefined;
  }
  if (d.type !== 'user') return undefined;
  const kind = (d.origin as { kind?: unknown } | undefined)?.kind;
  if (kind === 'human') return d.promptSource === 'sdk' ? 'peer' : 'human'; // sdk = 프로그램이 보낸 요청 — 사람이 볼 답이 아니다
  if (kind === 'peer') return 'peer';
  if (typeof kind === 'string') return 'other';
  return d.promptSource === 'system' ? 'peer' : undefined; // 출처 없는 시스템 턴 = 다른 세션의 idle 알림
}

function applyFollowUp(acc: ClaudeAccum, d: Record<string, unknown>): boolean {
  if (d.isSidechain === true) return false;
  const ts = typeof d.timestamp === 'string' ? Date.parse(d.timestamp) : NaN;
  if (Number.isNaN(ts)) return false;
  const opener = turnOpener(d);
  if (opener !== undefined) {
    acc.turnFrom = opener;
    if (opener === 'human') acc.lastHumanAt = ts;
    return true;
  }
  if (d.type === 'user' && firstText((d.message as { content?: unknown } | undefined)?.content).startsWith('[Request interrupted')) {
    acc.lastHumanAt = ts; // Esc 도 사람이 한 일 — 스스로 멈춘 세션은 대기로 세지 않는다
    return true;
  }
  if (d.type === 'assistant' && (acc.turnFrom === 'human' || acc.turnFrom === 'other')) {
    acc.lastReplyAt = ts;
    return true;
  }
  return false;
}

const HUMAN_NEEDLE = Buffer.from('"origin":{"kind":"human"');
const RECOVER_CHUNK = 1024 * 1024;
export const RECOVER_MAX_BYTES = 64 * 1024 * 1024;

/**
 * 부트스트랩 창 밖에 있는 사람의 마지막 요청을 찾아 후속 대기 필드만 채운다(토큰 합계는 건드리지 않는다).
 * 파일을 뒤에서부터 훑어 사람 줄을 찾고, 거기서부터 끝까지를 버릴 accum 으로 다시 읽는다. 찾았으면 true.
 */
export async function recoverFollowUp(
  acc: ClaudeAccum, filePath: string, maxBytes = RECOVER_MAX_BYTES,
): Promise<boolean> {
  const fh = await fs.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const floor = Math.max(0, size - maxBytes);
    const read = async (from: number, to: number): Promise<Buffer> => {
      const buf = Buffer.alloc(to - from);
      const { bytesRead } = await fh.read(buf, 0, buf.length, from);
      return buf.subarray(0, bytesRead);
    };
    let end = size;
    while (end > floor) {
      const start = Math.max(floor, end - RECOVER_CHUNK);
      const chunk = await read(start, Math.min(size, end + HUMAN_NEEDLE.length)); // 경계에 걸친 표식도 잡는다
      for (let at = chunk.lastIndexOf(HUMAN_NEEDLE); at >= 0; at = at > 0 ? chunk.lastIndexOf(HUMAN_NEEDLE, at - 1) : -1) {
        const lineStart = await lineStartBefore(read, start + at);
        const found = newClaudeAccum();
        const input = createReadStream(filePath, { start: lineStart });
        try {
          for await (const line of createInterface({ input, crlfDelay: Infinity })) {
            applyClaudeLine(found, line);
            if (found.lastHumanAt === undefined) break; // 첫 줄이 사람 요청이 아니다(sdk 등) — 더 앞을 본다
          }
        } finally {
          input.destroy(); // break 해도 스트림은 끝까지 읽는다
        }
        if (found.lastHumanAt === undefined) continue;
        // 읽는 사이 새로 붙은 줄을 watcher 가 먼저 반영했을 수 있다 — 더 새로운 값을 남긴다
        acc.lastHumanAt = Math.max(acc.lastHumanAt ?? 0, found.lastHumanAt);
        if (found.lastReplyAt !== undefined) acc.lastReplyAt = Math.max(acc.lastReplyAt ?? 0, found.lastReplyAt);
        acc.turnFrom ??= found.turnFrom;
        return true;
      }
      end = start;
    }
    return false;
  } finally {
    await fh.close();
  }
}

async function lineStartBefore(read: (from: number, to: number) => Promise<Buffer>, pos: number): Promise<number> {
  for (let end = pos; end > 0; end = Math.max(0, end - RECOVER_CHUNK)) {
    const start = Math.max(0, end - RECOVER_CHUNK);
    const nl = (await read(start, end)).lastIndexOf(10);
    if (nl >= 0) return start + nl + 1;
  }
  return 0;
}

/** content가 문자열이면 그대로, 배열이면 첫 text 항목 — 앞 공백 제거 */
function firstText(content: unknown): string {
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? String((content.find((i) =>
          i !== null && typeof i === 'object' && (i as Record<string, unknown>).type === 'text',
        ) as Record<string, unknown> | undefined)?.text ?? '')
      : '';
  return text.trimStart();
}

// 로컬 슬래시커맨드 에코(/mcp 등)는 type:user 문자열로 기록되지만 모델 턴을 시작하지 않음
// — 턴 시작으로 오인하면 Stop 없이 가짜 running이 됨 (실제 transcript에서 검증된 형식)
const LOCAL_CMD_PREFIXES = ['<command-name>', '<command-message>', '<local-command-stdout>'];

function isLocalCommandEcho(content: unknown): boolean {
  const t = firstText(content);
  return LOCAL_CMD_PREFIXES.some((p) => t.startsWith(p));
}

function truncate(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function claudeFields(acc: ClaudeAccum): SessionFields {
  return {
    model: acc.model,
    mode: [acc.sessionMode, acc.mode].filter(Boolean).join('·') || undefined,
    // 최신 질의가 요약이다 — ai-title 은 세션 초반에 한 번 생기고 고정되므로
    // 실프롬프트가 있으면 그것이 이긴다 (2026-09-02 CJ).
    topic: truncate(acc.lastPrompt, TOPIC_MAX) ?? acc.aiTitle,
    lastReply: acc.lastReply === undefined ? undefined
      : (truncate(acc.lastReply, TOPIC_MAX) ?? ''),
    cwd: acc.cwd,
    launchCwd: acc.launchCwd,
    gitBranch: acc.gitBranch,
    totalTokens: acc.input + acc.output + acc.cacheRead + acc.cacheCreate,
    contextTokens: acc.contextTokens,
    contextWindow: lookupModel(acc.model)?.context,
    costUsd: estimateClaudeCostUsd(acc.model, acc),
    lastHumanAt: acc.lastHumanAt,
    lastReplyAt: acc.lastReplyAt,
  };
}
