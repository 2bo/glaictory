// 設計役 (Claude) の出力の検証と、issue に置く工場カードの組み立て・読み取り。
// Claude の出力は信用しない: 型と長さを確かめ、カードを壊す文字列とメンションを無害にしてから書く。
import { createHash } from 'node:crypto';

export type Size = 'S' | 'M' | 'L';

export type Question = { question: string; options: string[]; recommended: number; why: string };

export type Design = {
  size: Size;
  summary: string;
  approach: string[];
  files: string[];
  mermaid: string;
  acceptance_criteria: string[];
  verify_commands: string[];
  questions: Question[];
  risks: string[];
  split: string[];
};

export type CardState = 'awaiting' | 'approved' | 'split';

export type CardData = {
  v: 1;
  state: CardState;
  round: number; // 設計を書いた回数 (revise で増える)
  design: Design;
  approvedBy?: string;
  approvedAt?: string;
  criteriaHash?: string;
  pageUrl?: string; // 設計ページ (Actions の成果物、zip にしない HTML)
};

export const CARD_MARKER = '<!-- glaictory:card -->';
const DATA_RE = /<!-- glaictory:data ([A-Za-z0-9+/=]+) -->/;
export const NEEDS_YOU = 'glaictory:needs-you';

// claude-code-action の --json-schema に渡す。単引用符を含めないこと (claude_args で囲むため)。
export const DESIGN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['size', 'summary', 'approach', 'files', 'mermaid', 'acceptance_criteria', 'verify_commands', 'questions', 'risks', 'split'],
  properties: {
    size: { type: 'string', enum: ['S', 'M', 'L'] },
    summary: { type: 'string' },
    approach: { type: 'array', items: { type: 'string' } },
    files: { type: 'array', items: { type: 'string' } },
    mermaid: { type: 'string' },
    acceptance_criteria: { type: 'array', items: { type: 'string' } },
    verify_commands: { type: 'array', items: { type: 'string' } },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'options', 'recommended', 'why'],
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          recommended: { type: 'integer' },
          why: { type: 'string' },
        },
      },
    },
    risks: { type: 'array', items: { type: 'string' } },
    split: { type: 'array', items: { type: 'string' } },
  },
} as const;

// カードの目印 (HTML コメント) を壊す並びを消し、長さを切る。メンションの無害化は書き出すときに md() で行う
export function clean(s: string, max: number): string {
  let t = s.replace(/<!--|-->/g, '').replace(/\r/g, '').replace(/\u200b/g, '').trim();
  if (t.length > max) t = `${t.slice(0, max)}…`;
  return t;
}

// Markdown の地の文に出すとき: @scope/pkg はコードにし、残りの @name は通知しないようにする。
// コードの中 (`...`) はそのまま (コードの中ではメンションにならない)
export function md(s: string): string {
  return s
    .split(/(`[^`]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/@([A-Za-z0-9_-]+\/[A-Za-z0-9._-]+)/g, '`@$1`')
            .split(/(`[^`]*`)/)
            .map((p, j) => (j % 2 === 1 ? p : p.replace(/@(?=[A-Za-z0-9_-])/g, '@\u200b')))
            .join(''),
    )
    .join('');
}

function strList(v: unknown, name: string, opts: { min?: number; max: number; len: number }): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`${name} は文字列の配列にする`);
  const list = (v as string[]).map((x) => clean(x, opts.len)).filter((x) => x !== '');
  if (list.length < (opts.min ?? 0)) throw new Error(`${name} は ${opts.min} 個以上要る`);
  return list.slice(0, opts.max);
}

const MERMAID_HEAD = /^(flowchart|graph|sequenceDiagram|stateDiagram(-v2)?|classDiagram|erDiagram)\b/;

export function validateDesign(raw: unknown): Design {
  const o = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  if (!o || typeof o !== 'object') throw new Error('設計が JSON のオブジェクトではない');
  if (o.size !== 'S' && o.size !== 'M' && o.size !== 'L') throw new Error('size は S / M / L');
  if (typeof o.summary !== 'string' || o.summary.trim() === '') throw new Error('summary が空');
  if (typeof o.mermaid !== 'string') throw new Error('mermaid は文字列');
  const mermaid = o.mermaid.replace(/```/g, '').trim().slice(0, 4000);
  if (mermaid !== '' && !MERMAID_HEAD.test(mermaid)) throw new Error('mermaid は flowchart などの図の種類で始める');
  if (!Array.isArray(o.questions)) throw new Error('questions は配列');
  const questions: Question[] = o.questions.slice(0, 5).map((q, i) => {
    const x = q as Record<string, unknown>;
    if (typeof x.question !== 'string') throw new Error(`questions[${i}].question が文字列でない`);
    const options = strList(x.options, `questions[${i}].options`, { min: 2, max: 4, len: 300 });
    const r = x.recommended;
    if (typeof r !== 'number' || !Number.isInteger(r) || r < 0 || r >= options.length) {
      throw new Error(`questions[${i}].recommended は 0〜${options.length - 1} の番号`);
    }
    return { question: clean(x.question, 400), options, recommended: r, why: clean(String(x.why ?? ''), 400) };
  });
  return {
    size: o.size,
    summary: clean(o.summary, 600),
    approach: strList(o.approach, 'approach', { max: 10, len: 200 }),
    files: strList(o.files, 'files', { max: 30, len: 200 }),
    mermaid,
    acceptance_criteria: strList(o.acceptance_criteria, 'acceptance_criteria', { min: 1, max: 15, len: 400 }),
    verify_commands: strList(o.verify_commands, 'verify_commands', { max: 10, len: 300 }),
    questions,
    risks: strList(o.risks, 'risks', { max: 6, len: 200 }),
    split: strList(o.split, 'split', { max: 8, len: 300 }),
  };
}

export function criteriaHash(d: Design): string {
  return createHash('sha256').update(d.acceptance_criteria.join('\n')).digest('hex').slice(0, 16);
}

const STATE_LABEL: Record<CardState, string> = {
  awaiting: '設計の確認待ち',
  approved: '承認済み',
  split: '大きすぎるので分割の提案',
};

const LETTERS = ['A', 'B', 'C', 'D'];

function details(summary: string, body: string[]): string[] {
  return ['<details>', `<summary>${summary}</summary>`, '', ...body, '', '</details>', ''];
}

// 上から: 状態と要約 → 返事のしかた → 質問 → 受け入れ条件 → 図 → 折りたたんだ詳細
export function renderCard(data: CardData): string {
  const d = data.design;
  const L: string[] = [CARD_MARKER, `## glaictory: ${STATE_LABEL[data.state]}`, ''];
  L.push(`> ${md(d.summary).replace(/\n+/g, ' ')}`, '');
  const meta = [`大きさ **${d.size}**`, `設計 ${data.round} 回目`];
  if (data.pageUrl) meta.push(`[設計ページを開く](${data.pageUrl})`);
  L.push(meta.join(' · '), '');

  if (data.state === 'approved') {
    L.push(`**${data.approvedBy}** が ${data.approvedAt} に承認。受け入れ条件は固定した (指紋 \`${data.criteriaHash}\`)。変えるときは新しい issue にする。`, '');
  } else {
    L.push('**返事のしかた** (この issue にコメント)', '');
    if (data.state === 'awaiting') {
      L.push(`- \`/glaictory approve\` … この設計で進める${d.questions.length > 0 ? ' (質問はおすすめで答える)' : ''}`);
    }
    L.push('- `/glaictory revise 直してほしいこと` … 設計をやり直す (例: `/glaictory revise Q1 は B`)', '');
  }

  if (d.questions.length > 0) {
    L.push('### 決めてほしいこと', '');
    d.questions.forEach((q, i) => {
      L.push(`**Q${i + 1}. ${md(q.question)}**`, '');
      q.options.forEach((o, j) => {
        L.push(j === q.recommended ? `- **${LETTERS[j]}) ${md(o)}** ← おすすめ` : `- ${LETTERS[j]}) ${md(o)}`);
      });
      if (q.why) L.push('', `<sub>おすすめの理由: ${md(q.why)}</sub>`);
      L.push('');
    });
  }

  if (data.state === 'split' && d.split.length > 0) {
    L.push('### 分け方の案', '', ...d.split.map((x, i) => `${i + 1}. ${md(x)}`), '');
  }

  L.push('### 受け入れ条件', '', ...d.acceptance_criteria.map((c) => `- [ ] ${md(c)}`), '');

  if (d.mermaid !== '') L.push('### 図', '', '```mermaid', d.mermaid, '```', '');

  if (d.approach.length > 0) L.push(...details(`手順 (${d.approach.length})`, d.approach.map((a, i) => `${i + 1}. ${md(a)}`)));
  if (d.files.length > 0) L.push(...details(`触るファイル (${d.files.length})`, d.files.map((f) => `- \`${f.replace(/`/g, '')}\``)));
  if (d.verify_commands.length > 0) {
    L.push(...details('検証コマンド', ['```sh', ...d.verify_commands.map((c) => c.replace(/```/g, '')), '```']));
  }
  if (d.risks.length > 0) L.push(...details(`気をつけること (${d.risks.length})`, d.risks.map((r) => `- ${md(r)}`)));

  const blob = Buffer.from(JSON.stringify(data)).toString('base64');
  L.push(`<!-- glaictory:data ${blob} -->`);
  return L.join('\n');
}

export function parseCard(body: string): CardData | null {
  if (!body.includes(CARD_MARKER)) return null;
  const m = DATA_RE.exec(body);
  if (!m?.[1]) return null;
  try {
    const data = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) as CardData;
    return data.v === 1 ? data : null;
  } catch {
    return null;
  }
}

export function approve(data: CardData, by: string, at: string): CardData {
  if (data.state === 'approved') throw new Error('もう承認済み');
  if (data.state === 'split') throw new Error('大きすぎるので承認できない。分けた issue を作るか、/glaictory revise で小さくする');
  return { ...data, state: 'approved', approvedBy: by, approvedAt: at, criteriaHash: criteriaHash(data.design) };
}
