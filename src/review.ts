// レビューの工程の判定と組み立て (副作用なし)。
// レビュー役 (Claude) の出力は信用しない: 形と長さを確かめ、差分にない行への指摘はコメントにせず本文に回す。
import { clean, md } from './design.ts';
import { HIDDEN_TESTS_SCHEMA } from './hidden.ts';

export type Severity = 'must' | 'should' | 'nit';

export type Finding = {
  path: string;
  line: number;
  end_line: number; // 複数行のときの最後の行。1 行なら 0
  severity: Severity;
  title: string;
  body: string;
  suggestion: string; // 置き換えるコード。なければ空
};

export type ReviewResult = { summary: string; findings: Finding[] };

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings', 'hidden_tests'],
  properties: {
    summary: { type: 'string' },
    // 受け入れ条件から書いた新しいテスト (頼まれたときだけ。ほかは空の配列)。工場が置いて実行する
    hidden_tests: HIDDEN_TESTS_SCHEMA,
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'line', 'end_line', 'severity', 'title', 'body', 'suggestion'],
        properties: {
          path: { type: 'string' },
          line: { type: 'integer' },
          end_line: { type: 'integer' },
          severity: { type: 'string', enum: ['must', 'should', 'nit'] },
          title: { type: 'string' },
          body: { type: 'string' },
          suggestion: { type: 'string' },
        },
      },
    },
  },
} as const;

export const MAX_FINDINGS = 15;

export function validateReview(raw: unknown): ReviewResult {
  const o = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  if (!o || typeof o !== 'object') throw new Error('レビューが JSON のオブジェクトではない');
  if (typeof o.summary !== 'string') throw new Error('summary は文字列');
  if (!Array.isArray(o.findings)) throw new Error('findings は配列');
  const findings = o.findings.slice(0, MAX_FINDINGS).map((f, i): Finding => {
    const x = f as Record<string, unknown>;
    if (typeof x.path !== 'string' || x.path.trim() === '') throw new Error(`findings[${i}].path が空`);
    const line = typeof x.line === 'number' && Number.isInteger(x.line) && x.line > 0 ? x.line : 0;
    const end = typeof x.end_line === 'number' && Number.isInteger(x.end_line) && x.end_line > line ? x.end_line : 0;
    const severity: Severity = x.severity === 'must' || x.severity === 'should' || x.severity === 'nit' ? x.severity : 'should';
    return {
      path: x.path.trim().replace(/^\.?\//, '').slice(0, 300),
      line,
      end_line: end,
      severity,
      title: clean(String(x.title ?? ''), 120),
      body: clean(String(x.body ?? ''), 800),
      // コードはそのまま使うので clean で切り詰めない。フェンスを壊す並びだけ消す
      suggestion: String(x.suggestion ?? '').replace(/```/g, '').replace(/\r/g, '').slice(0, 3000),
    };
  });
  return { summary: clean(o.summary, 600), findings };
}

// 統合 diff から、変更後のファイルで差分に出ている行 (コメントを付けられる行) を集める
export function diffRightLines(patch: string): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  let cur: Set<number> | null = null;
  let right = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      if (p === '/dev/null') cur = null;
      else {
        const path = p.replace(/^b\//, '');
        cur = map.get(path) ?? new Set();
        map.set(path, cur);
      }
      continue;
    }
    if (line.startsWith('--- ')) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      right = Number(h[1]);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('+') || line.startsWith(' ')) {
      cur.add(right);
      right++;
    }
    // '-' は左だけ、'\' (No newline) は数えない
  }
  return map;
}

const SEV: Record<Severity, string> = { must: '🔴 must', should: '🟡 should', nit: '⚪ nit' };

export const REVIEW_MARKER_RE = /<!-- glaictory:review round=(\d+) -->/;

export function needsFix(r: ReviewResult): boolean {
  return r.findings.some((f) => f.severity !== 'nit');
}

export const FINDING_MARKER_RE = /<!-- glaictory:finding (\d+) -->/;

function commentBody(f: Finding, withSuggestion: boolean, id: number): string {
  const L = [`<!-- glaictory:finding ${id} -->`, `**F${id} ${SEV[f.severity]}: ${md(f.title)}**`];
  if (f.body) L.push('', md(f.body));
  if (withSuggestion && f.suggestion !== '') L.push('', '```suggestion', f.suggestion.replace(/\n$/, ''), '```');
  return L.join('\n');
}

export type Rendered = {
  body: string;
  comments: { path: string; line: number; start_line?: number; side: 'RIGHT'; start_side?: 'RIGHT'; body: string }[];
};

export function renderReview(
  r: ReviewResult,
  o: { round: number; maxRounds: number; lines: Map<string, Set<number>>; next: 'fix' | 'limit' | 'human' | 'done' | 'only' },
): Rendered {
  const comments: Rendered['comments'] = [];
  const outside: (Finding & { id: number })[] = [];
  for (const [i, f] of r.findings.entries()) {
    const id = i + 1;
    const set = o.lines.get(f.path);
    const lines = f.end_line > 0 ? range(f.line, f.end_line) : [f.line];
    if (!set || f.line === 0 || !lines.every((n) => set.has(n))) {
      outside.push({ ...f, id });
      continue;
    }
    const c: Rendered['comments'][number] = { path: f.path, line: f.end_line || f.line, side: 'RIGHT', body: commentBody(f, true, id) };
    if (f.end_line > 0) {
      c.start_line = f.line;
      c.start_side = 'RIGHT';
    }
    comments.push(c);
  }
  const count = (s: Severity) => r.findings.filter((f) => f.severity === s).length;
  const L = [
    `<!-- glaictory:review round=${o.round} -->`,
    `### glaictory レビュー (${o.round} / ${o.maxRounds} 周目)`,
    '',
    `> ${md(r.summary).replace(/\n+/g, ' ')}`,
    '',
    r.findings.length === 0 ? '指摘なし。' : `指摘: ${SEV.must} ${count('must')} · ${SEV.should} ${count('should')} · ${SEV.nit} ${count('nit')}`,
    '',
  ];
  if (outside.length > 0) {
    L.push('**差分の外への指摘**', '');
    for (const f of outside) {
      const head = `- F${f.id} \`${f.path.replace(/`/g, '')}${f.line ? `:${f.line}` : ''}\` ${SEV[f.severity]}: ${md(f.title)}`;
      // 複数行の本文 (隠しテストの中身と出力) は折りたたむ。工場が組み立てた本文で、コードはフェンスの中にある
      if (f.body.includes('\n')) L.push(head, '', '<details><summary>詳しく</summary>', '', f.body, '', '</details>', '');
      else L.push(`${head}${f.body ? ` — ${md(f.body)}` : ''}`);
    }
    L.push('');
  }
  const NEXT = {
    fix: '工場の直し役が must / should を直して、もう一度レビューに回す。',
    limit: `レビューの周回の上限 (${o.maxRounds}) に来たので、工場はここで止める。残りは人が見て決める。`,
    human: '人の PR なので、提案だけ。直すかどうかは作者が決める。',
    done: '直すべき指摘はない (nit は直さずに残す)。マージするかは人が決める。',
    only: 'レビューだけの依頼なので、工場は直さない。',
  } as const;
  L.push(`<sub>${NEXT[o.next]}</sub>`);
  return { body: L.join('\n'), comments };
}

function range(a: number, b: number): number[] {
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}

// 工場がこの PR に書いたレビューの周回数
export function roundsSoFar(reviews: { body: string | null; user: { type: string } }[]): number {
  let max = 0;
  for (const r of reviews) {
    if (r.user.type !== 'Bot') continue;
    const m = REVIEW_MARKER_RE.exec(r.body ?? '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

// 直し役に渡す指摘 (nit は渡さない)
export function fixTask(r: ReviewResult): string {
  const L = ['# 直してほしい指摘 (工場のレビュー役から)', ''];
  r.findings.forEach((f, i) => {
      if (f.severity === 'nit') return;
      L.push(`## F${i + 1} [${f.severity}] ${f.title}`, '', `場所: \`${f.path}${f.line ? `:${f.line}${f.end_line ? `-${f.end_line}` : ''}` : ''}\``, '');
      if (f.body) L.push(f.body, '');
      if (f.suggestion) L.push('提案:', '', '```', f.suggestion, '```', '');
    });
  return L.join('\n');
}

// 直し役の報告: 指摘ごとに、直したか、直さなかったか (理由つき)
export type FixResponse = { id: number; status: 'fixed' | 'not_fixed'; note: string };
export type FixResult = { summary: string; changes: string[]; responses: FixResponse[]; notes: string[]; blocked: string };

export const FIX_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changes', 'responses', 'notes', 'blocked'],
  properties: {
    summary: { type: 'string' },
    changes: { type: 'array', items: { type: 'string' } },
    responses: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'status', 'note'],
        properties: {
          id: { type: 'integer' },
          status: { type: 'string', enum: ['fixed', 'not_fixed'] },
          note: { type: 'string' },
        },
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
    blocked: { type: 'string' },
  },
} as const;

export function validateFix(raw: unknown): FixResult {
  const o = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  if (!o || typeof o !== 'object') throw new Error('直し役の報告が JSON のオブジェクトではない');
  const list = (v: unknown, max: number, len: number) =>
    (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []).map((x) => clean(x, len)).filter((x) => x !== '').slice(0, max);
  const responses = (Array.isArray(o.responses) ? o.responses : []).slice(0, MAX_FINDINGS).flatMap((x): FixResponse[] => {
    const r = x as Record<string, unknown>;
    if (typeof r.id !== 'number' || !Number.isInteger(r.id) || r.id < 1) return [];
    return [{ id: r.id, status: r.status === 'fixed' ? 'fixed' : 'not_fixed', note: clean(String(r.note ?? ''), 400) }];
  });
  return { summary: clean(String(o.summary ?? ''), 600), changes: list(o.changes, 15, 200), responses, notes: list(o.notes, 8, 300), blocked: clean(String(o.blocked ?? ''), 500) };
}

// 行コメントへの返信の文
export function replyBody(r: FixResponse | undefined, severity: Severity | undefined, sha: string): string {
  const at = sha ? ` (${sha.slice(0, 7)})` : '';
  if (!r) {
    return severity === 'nit'
      ? 'glaictory: nit なので、今回は直していない。直すかは人が決める。'
      : 'glaictory: 直し役から、この指摘への報告がなかった。人が確かめてほしい。';
  }
  return r.status === 'fixed'
    ? `glaictory: ✅ 直した${at}。${r.note ? md(r.note) : ''}`
    : `glaictory: ↩️ 直さなかった。${r.note ? `理由: ${md(r.note)}` : '理由の報告なし。'}`;
}
