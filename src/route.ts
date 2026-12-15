// GitHub のイベントを工場の入口に振り分ける。副作用はなく、判定だけを返す。
import type { Config } from './config.ts';

export type Entry =
  | 'design' // 設計から (issue に glaictory)
  | 'build' // 実装 → レビュー → 判定 (設計済みの issue)
  | 'build-only' // 実装して PR を出すだけ。自動マージしない
  | 'review' // PR をレビューし、工場の PR なら直す
  | 'review-only' // PR にレビューコメントを書くだけ
  | 'approve' // 人が /glaictory approve で設計を承認
  | 'revise' // 人が /glaictory revise ... で設計のやり直しを頼んだ
  | 'command' // それ以外の /glaictory コマンド (help を返す)
  | 'judge' // CI が終わった工場の PR のリスク判定
  | 'daily' // 毎日の見回り (学習、週 1 回の改善レポート)
  | 'kaizen' // 改善レポートを今すぐ (/glaictory kaizen)
  | 'skip';

export type Decision = { entry: Entry; number: number | null; reason: string };

// GitHub の webhook payload のうち、使う所だけの型。
type User = { login?: string; type?: string };
type Payload = {
  action?: string;
  sender?: User;
  label?: { name?: string };
  issue?: { number?: number; pull_request?: unknown };
  pull_request?: { number?: number; head?: { ref?: string; repo?: { full_name?: string } | null }; user?: User };
  comment?: { body?: string; user?: User };
  repository?: { full_name?: string; owner?: User };
  workflow_run?: {
    conclusion?: string | null;
    head_branch?: string;
    event?: string;
    head_repository?: { full_name?: string } | null;
    pull_requests?: { number?: number }[];
  };
};

export const BRANCH_PREFIX = 'glaictory/';
export const COMMAND = '/glaictory';

const skip = (reason: string, number: number | null = null): Decision => ({ entry: 'skip', number, reason });

function isBot(u: User | undefined): boolean {
  return !u || u.type === 'Bot' || (u.login ?? '').endsWith('[bot]');
}

// allowed_actors が空なら、個人アカウントのリポジトリの持ち主だけを許す。org は明示が必要。
export function isAllowed(login: string | undefined, payload: Payload, config: Config): boolean {
  if (!login) return false;
  if (config.allowedActors.length > 0) return config.allowedActors.includes(login);
  const owner = payload.repository?.owner;
  return owner?.type === 'User' && owner.login === login;
}

export function route(eventName: string, payload: Payload, config: Config): Decision {
  const L = config.labels;
  const sender = payload.sender;

  if (eventName === 'schedule' || eventName === 'workflow_dispatch') {
    return { entry: 'daily', number: null, reason: '毎日の見回り' };
  }

  if (eventName === 'workflow_run') {
    const run = payload.workflow_run;
    if (!run) return skip('workflow_run の中身がない');
    if (!(run.head_branch ?? '').startsWith(BRANCH_PREFIX)) return skip('工場のブランチではない');
    if (run.head_branch === `${BRANCH_PREFIX}memory`) return skip('学習の PR は判定しない');
    if (run.head_repository?.full_name !== payload.repository?.full_name) return skip('フォークからの実行');
    const pr = run.pull_requests?.[0]?.number ?? null;
    if (pr === null) return skip('PR にひもづかない CI');
    return { entry: 'judge', number: pr, reason: `CI ${run.conclusion ?? '?'} → リスク判定` };
  }

  // 工場の App が自分の PR に review ラベルを付け直したときだけ、bot の操作でも動く (実装 → レビュー → 直す の周回)。
  // 周回の上限はレビューの側で数える
  if (eventName === 'pull_request' && payload.action === 'labeled' && isBot(sender)) {
    const pr = payload.pull_request;
    const n = pr?.number ?? null;
    if (payload.label?.name !== L.review) return skip('bot の操作', n);
    if (!(pr?.head?.ref ?? '').startsWith(BRANCH_PREFIX)) return skip('工場のブランチではない PR への bot の操作', n);
    if (pr?.head?.repo?.full_name !== payload.repository?.full_name) return skip('フォークの PR はレビューしない', n);
    return { entry: 'review', number: n, reason: '工場の PR のレビュー (工場から)' };
  }

  // ここから下は人の操作が起点。工場自身 (bot) の書き込みでは動かない (二重起動を防ぐ)
  if (isBot(sender)) return skip('bot の操作');
  if (!isAllowed(sender?.login, payload, config)) return skip(`${sender?.login ?? '?'} は allowed_actors にいない`);

  if (eventName === 'issues' && payload.action === 'labeled') {
    const n = payload.issue?.number ?? null;
    const name = payload.label?.name;
    if (name === L.design) return { entry: 'design', number: n, reason: '設計から' };
    if (name === L.build) return { entry: 'build', number: n, reason: '実装から' };
    if (name === L.buildOnly) return { entry: 'build-only', number: n, reason: '実装だけ' };
    if (name === L.review || name === L.reviewOnly) return skip('レビューのラベルは PR に付ける', n);
    return skip('工場のラベルではない', n);
  }

  if (eventName === 'pull_request' && payload.action === 'labeled') {
    const pr = payload.pull_request;
    const n = pr?.number ?? null;
    const name = payload.label?.name;
    if (name !== L.review && name !== L.reviewOnly) return skip('工場のラベルではない', n);
    if (pr?.head?.repo?.full_name !== payload.repository?.full_name) return skip('フォークの PR はレビューしない', n);
    return name === L.review
      ? { entry: 'review', number: n, reason: 'レビューから' }
      : { entry: 'review-only', number: n, reason: 'レビューだけ' };
  }

  if (eventName === 'issue_comment' && payload.action === 'created') {
    const n = payload.issue?.number ?? null;
    const body = (payload.comment?.body ?? '').trim();
    if (body !== COMMAND && !body.startsWith(`${COMMAND} `)) return skip('工場へのコマンドではない', n);
    const sub = body.slice(COMMAND.length).trim().split(/\s+/)[0] ?? '';
    if (sub === 'approve' || sub === 'ok') return { entry: 'approve', number: n, reason: '設計の承認' };
    if (sub === 'revise') return { entry: 'revise', number: n, reason: '設計のやり直し' };
    if (sub === 'learn') return { entry: 'daily', number: n, reason: '学習を手で回す' };
    if (sub === 'kaizen') return { entry: 'kaizen', number: n, reason: '改善レポートを今すぐ' };
    return { entry: 'command', number: n, reason: `コマンド: ${sub || '(なし)'}` };
  }

  return skip(`${eventName}/${payload.action ?? ''} は扱わない`);
}
