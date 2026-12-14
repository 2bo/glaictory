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

// カードの中で意味を持つ並びと、人へのメンションを消す
export function clean(s: string, max: number): string {
  let t = s.replace(/<!--|-->/g, '').replace(/@(?=[A-Za-z0-9_-])/g, '@​').replace(/\r/g, '').trim();
  if (t.length > max) t = `${t.slice(0, max)}…`;
  return t;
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
    summary: clean(o.summary, 1500),
    approach: strList(o.approach, 'approach', { max: 15, len: 400 }),
    files: strList(o.files, 'files', { max: 30, len: 200 }),
    mermaid,
    acceptance_criteria: strList(o.acceptance_criteria, 'acceptance_criteria', { min: 1, max: 15, len: 400 }),
    verify_commands: strList(o.verify_commands, 'verify_commands', { max: 10, len: 300 }),
    questions,
    risks: strList(o.risks, 'risks', { max: 10, len: 400 }),
    split: strList(o.split, 'split', { max: 8, len: 300 }),
  };
}

export function criteriaHash(d: Design): string {
  return createHash('sha256').update(d.acceptance_criteria.join('\n')).digest('hex').slice(0, 16);
}

const STATE_LABEL: Record<CardState, string> = {
  awaiting: '設計の確認待ち',
  approved: '承認済み',
  split: '分割の提案 (大きすぎる)',
};

const LETTERS = ['A', 'B', 'C', 'D'];

export function renderCard(data: CardData): string {
  const d = data.design;
  const lines: string[] = [CARD_MARKER, '## glaictory 工場カード', ''];
  lines.push(`**状態**: ${STATE_LABEL[data.state]} · **大きさ**: ${d.size} · **設計**: ${data.round} 回目`);
  if (data.state === 'approved') {
    lines.push(`**承認**: ${data.approvedBy} (${data.approvedAt}) · 受け入れ条件の指紋 \`${data.criteriaHash}\``);
  }
  lines.push('', '### 設計', '', d.summary, '');
  if (d.approach.length > 0) lines.push(...d.approach.map((a, i) => `${i + 1}. ${a}`), '');
  if (d.mermaid !== '') lines.push('```mermaid', d.mermaid, '```', '');
  if (d.files.length > 0) lines.push(`触るファイル: ${d.files.map((f) => `\`${f.replace(/`/g, '')}\``).join(' ')}`, '');
  if (data.state === 'split') {
    lines.push('### 分け方の案', '', ...d.split.map((s) => `- ${s}`), '');
  }
  lines.push('### 受け入れ条件', '', ...d.acceptance_criteria.map((c) => `- [ ] ${c}`), '');
  if (data.state === 'approved') lines.push('_承認のあとは書き換えない。変えるときは新しい issue にする。_', '');
  if (d.verify_commands.length > 0) {
    lines.push('### 検証コマンド', '', '```sh', ...d.verify_commands.map((c) => c.replace(/```/g, '')), '```', '');
  }
  if (d.risks.length > 0) lines.push('### 気をつけること', '', ...d.risks.map((r) => `- ${r}`), '');
  if (d.questions.length > 0) {
    lines.push('### 確認してほしいこと', '');
    d.questions.forEach((q, i) => {
      lines.push(`**Q${i + 1}. ${q.question}**`);
      q.options.forEach((o, j) => {
        lines.push(`- ${LETTERS[j]}) ${o}${j === q.recommended ? ' ← おすすめ' : ''}`);
      });
      if (q.why) lines.push(`  - おすすめの理由: ${q.why}`);
      lines.push('');
    });
  }
  if (data.state !== 'approved') {
    lines.push('### 返事のしかた', '');
    if (data.state === 'awaiting') {
      lines.push(`- \`/glaictory approve\` … この設計で承認する${d.questions.length > 0 ? ' (質問はおすすめで答える)' : ''}`);
    }
    lines.push('- `/glaictory revise 直してほしいこと` … 設計をやり直す (例: `/glaictory revise Q1 は B`)', '');
  }
  const blob = Buffer.from(JSON.stringify(data)).toString('base64');
  lines.push(`<!-- glaictory:data ${blob} -->`);
  return lines.join('\n');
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
