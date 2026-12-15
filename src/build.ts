// 実装の工程の判定と組み立て (副作用なし)。
// 実装役 (Claude) の出力も変更 (パッチ) も信用しない: 形と長さを確かめ、触ってはいけない所を弾いてから PR にする。
import { clean, type CardData, md } from './design.ts';
import { BRANCH_PREFIX } from './route.ts';

export type CriterionStatus = 'done' | 'not_done' | 'unsure';

export type BuildResult = {
  summary: string;
  changes: string[];
  criteria: { criterion: string; status: CriterionStatus; note: string }[];
  notes: string[];
  blocked: string; // 進められなかった理由 (進めたら空)
};

export type VerifyResult = { command: string; exit: number | null; seconds: number; tail: string };

// claude-code-action の --json-schema に渡す。単引用符を含めないこと
export const BUILD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changes', 'criteria', 'notes', 'blocked'],
  properties: {
    summary: { type: 'string' },
    changes: { type: 'array', items: { type: 'string' } },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['criterion', 'status', 'note'],
        properties: {
          criterion: { type: 'string' },
          status: { type: 'string', enum: ['done', 'not_done', 'unsure'] },
          note: { type: 'string' },
        },
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
    blocked: { type: 'string' },
  },
} as const;

// 実装役が変えてはいけない所。App に workflows の権限がないので .github は push もできない
export const BUILD_DENY = ['.github/**', '.glaictory/**', '**/.env', '**/.env.*', '**/.envrc'];
export const MAX_PATCH_BYTES = 5 * 1024 * 1024;

export function branchFor(issue: number): string {
  return `${BRANCH_PREFIX}issue-${issue}`;
}

export function validateBuild(raw: unknown): BuildResult {
  const o = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  if (!o || typeof o !== 'object') throw new Error('実装の報告が JSON のオブジェクトではない');
  if (typeof o.summary !== 'string') throw new Error('summary は文字列');
  const list = (v: unknown, name: string, max: number, len: number): string[] => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`${name} は文字列の配列にする`);
    return (v as string[]).map((x) => clean(x, len)).filter((x) => x !== '').slice(0, max);
  };
  if (!Array.isArray(o.criteria)) throw new Error('criteria は配列');
  const criteria = o.criteria.slice(0, 20).map((c, i) => {
    const x = c as Record<string, unknown>;
    if (typeof x.criterion !== 'string') throw new Error(`criteria[${i}].criterion が文字列でない`);
    const status: CriterionStatus = x.status === 'done' || x.status === 'not_done' || x.status === 'unsure' ? x.status : 'unsure';
    return { criterion: clean(x.criterion, 400), status, note: clean(String(x.note ?? ''), 300) };
  });
  return {
    summary: clean(o.summary, 600),
    changes: list(o.changes, 'changes', 15, 200),
    criteria,
    notes: list(o.notes, 'notes', 8, 300),
    blocked: clean(String(o.blocked ?? ''), 500),
  };
}

// glob (** と * と ?) を正規表現にする。パスは / 区切り、先頭に / なし
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function matchAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

// git diff の見出し (diff --git a/X b/Y) から、変わるファイルを全部取る (改名の前後の両方)
export function patchFiles(patch: string): string[] {
  const files = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    files.add(m[1] as string);
    files.add(m[2] as string);
  }
  return [...files];
}

export function patchStat(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

const STATUS_MARK: Record<CriterionStatus, string> = { done: '✅', not_done: '❌', unsure: '❓' };

function fence(s: string): string {
  return ['```', s.replace(/```/g, "'''"), '```'].join('\n');
}

export const PR_MARKER = '<!-- glaictory:pr -->';

// PR の本文に隠して持つ、判定に使う値。直しのたびに検証の結果を書き換える
export type PrMeta = { entry: 'build' | 'build-only'; verifyTotal: number; verifyFailed: number };
const META_RE = /<!-- glaictory:meta (\{[^\n]*?\}) -->/;

export function prMeta(body: string | null): PrMeta | null {
  const m = META_RE.exec(body ?? '');
  if (!m?.[1]) return null;
  try {
    const o = JSON.parse(m[1]) as Partial<PrMeta>;
    return {
      entry: o.entry === 'build-only' ? 'build-only' : 'build',
      verifyTotal: Number(o.verifyTotal ?? 0),
      verifyFailed: Number(o.verifyFailed ?? 0),
    };
  } catch {
    return null;
  }
}

export function withPrMeta(body: string, meta: PrMeta): string {
  const line = `<!-- glaictory:meta ${JSON.stringify(meta)} -->`;
  return META_RE.test(body) ? body.replace(META_RE, line) : `${body}\n${line}`;
}

export function renderPrBody(o: {
  issue: number;
  result: BuildResult;
  verify: VerifyResult[];
  card: CardData | null;
  runUrl: string;
  files: number;
  stat: { added: number; removed: number };
  entry?: 'build' | 'build-only';
}): string {
  const r = o.result;
  const L: string[] = [PR_MARKER, `Closes #${o.issue}`, '', `> ${md(r.summary).replace(/\n+/g, ' ')}`, ''];
  const meta = [`${o.files} ファイル`, `+${o.stat.added} / -${o.stat.removed}`];
  if (o.card?.criteriaHash) meta.push(`受け入れ条件の指紋 \`${o.card.criteriaHash}\``);
  if (o.runUrl) meta.push(`[実行ログ](${o.runUrl})`);
  L.push(meta.join(' · '), '');

  const failed = o.verify.filter((v) => v.exit !== 0);
  L.push('### 検証コマンド (工場が実装のあとに実行)', '');
  if (o.verify.length === 0) L.push('検証コマンドがない。', '');
  else {
    L.push(failed.length === 0 ? `すべて通った (${o.verify.length} 本)。` : `**${failed.length} 本が通らなかった** (${o.verify.length} 本中)。`, '');
    for (const v of o.verify) L.push(`- ${v.exit === 0 ? '✅' : '❌'} \`${v.command.replace(/`/g, '')}\` (${v.exit === null ? '時間切れ' : `終了コード ${v.exit}`}, ${v.seconds} 秒)`);
    L.push('');
    for (const v of failed) {
      L.push('<details>', `<summary>❌ ${md(v.command.replace(/`/g, ''))} の出力 (最後の部分)</summary>`, '', fence(v.tail), '', '</details>', '');
    }
  }

  L.push('### 受け入れ条件 (実装役の自己申告)', '');
  if (r.criteria.length === 0) L.push('報告なし。', '');
  else L.push(...r.criteria.map((c) => `- ${STATUS_MARK[c.status]} ${md(c.criterion)}${c.note ? ` — ${md(c.note)}` : ''}`), '');

  if (r.changes.length > 0) L.push('<details>', `<summary>変えたこと (${r.changes.length})</summary>`, '', ...r.changes.map((c) => `- ${md(c)}`), '', '</details>', '');
  if (r.notes.length > 0) L.push('### 気になったこと', '', ...r.notes.map((n) => `- ${md(n)}`), '');
  L.push(
    o.entry === 'build-only'
      ? '<sub>glaictory が作った PR (実装だけの依頼)。自動マージはしない。マージするかは人が決める。</sub>'
      : '<sub>glaictory が作った PR。レビューのあと、工場が自動マージしてよいかを判定する。</sub>',
  );
  return withPrMeta(L.join('\n'), {
    entry: o.entry ?? 'build',
    verifyTotal: o.verify.length,
    verifyFailed: o.verify.filter((v) => v.exit !== 0).length,
  });
}

export function commitMessage(issue: number, title: string, r: BuildResult): string {
  const head = clean(title, 70).replace(/\n/g, ' ');
  const body = r.changes.map((c) => `- ${c}`).join('\n');
  return `${head} (#${issue})\n\n${r.summary}\n${body ? `\n${body}\n` : ''}`;
}
