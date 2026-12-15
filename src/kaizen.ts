// 工場の改善レポート (副作用なし)。Actions の実行の時間と、Claude の実行記録 (metrics.ts) を集計し、
// 改善役 (Claude) が見つけた無駄・つまずき・失敗と改善案を、リポジトリの issue に書く形にする。
import { clean, md } from './design.ts';
import type { Metrics } from './metrics.ts';

export const KAIZEN_LABEL = 'glaictory:kaizen';
export const KAIZEN_TITLE = 'glaictory 改善レポート';
const UNTIL_RE = /<!-- glaictory:kaizen-until (\S+) -->/;

export type JobTime = { runId: string; event: string; job: string; seconds: number; conclusion: string };

export type Aggregate = {
  since: string;
  until: string;
  runs: number;
  billableMinutes: number; // ジョブごとに 1 分単位で切り上げた合計
  wallMinutes: number;
  failedJobs: { job: string; runId: string }[];
  byJob: { job: string; count: number; minutes: number; billable: number }[];
  claude: { job: string; runs: number; turns: number; minutes: number; costUsd: number; errors: number; denials: number }[];
};

export type Finding = { kind: 'waste' | 'stumble' | 'failure'; title: string; evidence: string; proposal: string; target: 'glaictory' | 'repo' };
export type KaizenResult = { summary: string; findings: Finding[] };

export const KAIZEN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'title', 'evidence', 'proposal', 'target'],
        properties: {
          kind: { type: 'string', enum: ['waste', 'stumble', 'failure'] },
          title: { type: 'string' },
          evidence: { type: 'string' },
          proposal: { type: 'string' },
          target: { type: 'string', enum: ['glaictory', 'repo'] },
        },
      },
    },
  },
} as const;

export function kaizenUntil(body: string): string | null {
  return UNTIL_RE.exec(body)?.[1] ?? null;
}

export function withKaizenUntil(body: string, until: string): string {
  const line = `<!-- glaictory:kaizen-until ${until} -->`;
  return UNTIL_RE.test(body) ? body.replace(UNTIL_RE, line) : `${body}\n\n${line}`;
}

// 前回のレポートから every 日たったか (force なら常に)
export function due(lastUntil: string | null, now: Date, everyDays: number, force: boolean): boolean {
  if (force || !lastUntil) return true;
  return now.getTime() - Date.parse(lastUntil) >= everyDays * 86400_000 - 3600_000;
}

export function aggregate(jobs: JobTime[], metrics: Metrics[], since: string, until: string): Aggregate {
  const by = new Map<string, { count: number; seconds: number; billable: number }>();
  for (const j of jobs) {
    const x = by.get(j.job) ?? { count: 0, seconds: 0, billable: 0 };
    x.count++;
    x.seconds += j.seconds;
    x.billable += j.seconds > 0 ? Math.ceil(j.seconds / 60) : 0;
    by.set(j.job, x);
  }
  const claude = new Map<string, Aggregate['claude'][number]>();
  for (const m of metrics) {
    if (!m.ran) continue;
    const x = claude.get(m.job) ?? { job: m.job, runs: 0, turns: 0, minutes: 0, costUsd: 0, errors: 0, denials: 0 };
    x.runs++;
    x.turns += m.turns;
    x.minutes += m.durationMs / 60000;
    x.costUsd += m.costUsd;
    x.errors += m.errors.length;
    x.denials += m.denials.length;
    claude.set(m.job, x);
  }
  const r1 = (n: number) => Math.round(n * 10) / 10;
  return {
    since,
    until,
    runs: new Set(jobs.map((j) => j.runId)).size,
    billableMinutes: [...by.values()].reduce((a, b) => a + b.billable, 0),
    wallMinutes: r1(jobs.reduce((a, j) => a + j.seconds, 0) / 60),
    failedJobs: jobs.filter((j) => j.conclusion === 'failure').map((j) => ({ job: j.job, runId: j.runId })),
    byJob: [...by.entries()]
      .map(([job, x]) => ({ job, count: x.count, minutes: r1(x.seconds / 60), billable: x.billable }))
      .sort((a, b) => b.billable - a.billable),
    claude: [...claude.values()].map((x) => ({ ...x, minutes: r1(x.minutes), costUsd: Math.round(x.costUsd * 100) / 100 })),
  };
}

export function validateKaizen(raw: unknown): KaizenResult {
  const o = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  if (!o || typeof o !== 'object') throw new Error('改善レポートが JSON のオブジェクトではない');
  const findings = (Array.isArray(o.findings) ? o.findings : []).slice(0, 12).flatMap((f): Finding[] => {
    const x = f as Record<string, unknown>;
    if (typeof x.title !== 'string' || x.title.trim() === '') return [];
    return [
      {
        kind: x.kind === 'waste' || x.kind === 'failure' ? x.kind : 'stumble',
        title: clean(x.title, 120),
        evidence: clean(String(x.evidence ?? ''), 400),
        proposal: clean(String(x.proposal ?? ''), 400),
        target: x.target === 'repo' ? 'repo' : 'glaictory',
      },
    ];
  });
  return { summary: clean(String(o.summary ?? ''), 600), findings };
}

const KIND = { waste: '🐢 無駄', stumble: '🪨 つまずき', failure: '💥 失敗' } as const;

export function renderReport(a: Aggregate, r: KaizenResult, runUrl: string): string {
  const L = [
    `### glaictory 改善レポート (${a.since.slice(0, 10)} 〜 ${a.until.slice(0, 10)})`,
    '',
    `> ${md(r.summary).replace(/\n+/g, ' ')}`,
    '',
    `実行 ${a.runs} 回 · 課金の分数 **${a.billableMinutes} 分** (動いた時間 ${a.wallMinutes} 分) · 失敗したジョブ ${a.failedJobs.length} 個`,
    '',
  ];
  if (a.claude.length > 0) {
    L.push('| 役 | 回数 | ターン (平均) | 時間 | 換算コスト | 道具の失敗 | 拒否 |', '|---|---|---|---|---|---|---|');
    for (const c of a.claude) {
      L.push(`| ${c.job} | ${c.runs} | ${c.turns} (${Math.round(c.turns / c.runs)}) | ${c.minutes} 分 | $${c.costUsd} | ${c.errors} | ${c.denials} |`);
    }
    L.push('');
  }
  const section = (target: Finding['target'], head: string) => {
    const fs = r.findings.filter((f) => f.target === target);
    if (fs.length === 0) return;
    L.push(`#### ${head}`, '');
    for (const f of fs) {
      L.push(`- **${KIND[f.kind]}: ${md(f.title)}**`);
      if (f.evidence) L.push(`  - 根拠: ${md(f.evidence)}`);
      if (f.proposal) L.push(`  - 案: ${md(f.proposal)}`);
    }
    L.push('');
  };
  section('glaictory', 'glaictory 本体の改善案');
  section('repo', 'このリポジトリの改善案 (設定・memory・検証コマンド)');
  if (r.findings.length === 0) L.push('目立つ無駄やつまずきはなかった。', '');
  L.push('<details>', '<summary>ジョブごとの時間</summary>', '', '| ジョブ | 回数 | 動いた時間 | 課金の分数 |', '|---|---|---|---|');
  for (const j of a.byJob) L.push(`| ${j.job} | ${j.count} | ${j.minutes} 分 | ${j.billable} 分 |`);
  L.push('', '</details>', '', `<sub>換算コストは API で払った場合の値で、Pro の定額では請求されない。${runUrl ? ` [実行ログ](${runUrl})` : ''}</sub>`);
  return L.join('\n');
}
