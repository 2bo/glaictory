// Claude の実行記録 (claude-code-action の claude-execution-output.json) から、改善に使う数字だけを取り出す。
// 会話の中身 (コードやファイルの中身) は持ち出さない: 道具の名前、短く切ったコマンドとエラー、回数だけ。
//   node src/metrics.ts record <job>  … $RUNNER_TEMP/glaictory-metrics/<job>.json に書く (Actions の成果物にする)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Metrics = {
  v: 1;
  job: string; // design / build / review / fix / learn
  number: number; // issue / PR の番号 (学習は 0)
  runId: string;
  at: string;
  ran: boolean; // 実行記録があったか
  turns: number;
  durationMs: number;
  costUsd: number; // API で払った場合の換算 (Pro の定額では請求されない)
  isError: boolean;
  subtype: string;
  tools: Record<string, number>; // 道具ごとの呼び出し回数
  errors: { tool: string; input: string; error: string }[]; // 失敗した道具の呼び出し (先頭だけ)
  denials: { tool: string; input: string }[]; // 断られた呼び出し
  repeats: { command: string; count: number }[]; // 同じ Bash コマンドを 3 回以上
};

type Block = { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean; content?: unknown };
type Msg = {
  type?: string;
  subtype?: string;
  message?: { content?: Block[] | string };
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  is_error?: boolean;
  permission_denials?: { tool_name?: string; tool_input?: Record<string, unknown> }[];
};

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s).replace(/\s+/g, ' ').trim();

// 道具の入力のうち、何をしたかが分かる所だけ (中身は持ち出さない)
export function inputOf(tool: string, input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  if (tool === 'Bash') return short(String(input.command ?? ''), 160);
  for (const k of ['file_path', 'path', 'pattern', 'url', 'query']) if (typeof input[k] === 'string') return short(input[k] as string, 160);
  return '';
}

function text(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === 'object' && x && 'text' in x ? String((x as { text: unknown }).text) : '')).join(' ');
  return '';
}

export function parseExecution(raw: string): Msg[] {
  const t = raw.trim();
  if (t === '') return [];
  if (t.startsWith('[')) return JSON.parse(t) as Msg[];
  return t.split('\n').flatMap((l) => {
    try {
      return [JSON.parse(l) as Msg];
    } catch {
      return [];
    }
  });
}

export function summarize(msgs: Msg[], meta: { job: string; number: number; runId: string; at: string }): Metrics {
  const tools: Record<string, number> = {};
  const uses = new Map<string, { name: string; input: string }>();
  const errors: Metrics['errors'] = [];
  const bash = new Map<string, number>();
  for (const m of msgs) {
    const content = m.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type === 'tool_use' && b.name) {
        tools[b.name] = (tools[b.name] ?? 0) + 1;
        const input = inputOf(b.name, b.input);
        if (b.id) uses.set(b.id, { name: b.name, input });
        if (b.name === 'Bash' && input) bash.set(input, (bash.get(input) ?? 0) + 1);
      }
      if (b.type === 'tool_result' && b.is_error && errors.length < 20) {
        const u = b.tool_use_id ? uses.get(b.tool_use_id) : undefined;
        errors.push({ tool: u?.name ?? '?', input: u?.input ?? '', error: short(text(b.content), 240) });
      }
    }
  }
  const result = [...msgs].reverse().find((m) => m.type === 'result');
  return {
    v: 1,
    ...meta,
    ran: msgs.length > 0,
    turns: result?.num_turns ?? 0,
    durationMs: result?.duration_ms ?? 0,
    costUsd: Math.round((result?.total_cost_usd ?? 0) * 10000) / 10000,
    isError: result?.is_error ?? false,
    subtype: result?.subtype ?? (msgs.length > 0 ? 'unknown' : 'not-run'),
    tools,
    errors,
    denials: (result?.permission_denials ?? []).slice(0, 20).map((d) => ({ tool: d.tool_name ?? '?', input: inputOf(d.tool_name ?? '', d.tool_input) })),
    repeats: [...bash.entries()].filter(([, n]) => n >= 3).map(([command, count]) => ({ command, count })),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const job = process.argv[3] ?? 'unknown';
  const tmp = process.env.RUNNER_TEMP ?? '.';
  const file = join(tmp, 'claude-execution-output.json');
  const msgs = existsSync(file) ? parseExecution(readFileSync(file, 'utf8')) : [];
  const m = summarize(msgs, { job, number: Number(process.env.NUMBER ?? '0'), runId: process.env.GITHUB_RUN_ID ?? '', at: new Date().toISOString() });
  const dir = join(tmp, 'glaictory-metrics');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${job}.json`), JSON.stringify(m));
  console.log(`記録: ${job} ${m.turns} ターン ${Math.round(m.durationMs / 1000)} 秒 失敗 ${m.errors.length} 拒否 ${m.denials.length} 繰り返し ${m.repeats.length}`);
}
