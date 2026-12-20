// 隠しテストとレビュー役のモデル選び (副作用なし)。
//
// 隠しテスト: レビュー役が受け入れ条件から新しいテストを書き、工場がそれを置いて検証コマンドを実行する。
// 実装役と直し役はテストを見ないまま作るので、「テストに合わせて作っただけ」の実装を見つけられる。
// 落ちたときだけ、指摘としてテストの中身を見せる (直すために要る)。
import type { VerifyResult } from './build.ts';
import { matchAny, patchFiles, patchStat } from './build.ts';
import type { Config } from './config.ts';
import type { Finding } from './review.ts';

export type HiddenTest = { path: string; criterion: string; content: string };

export const HIDDEN_TESTS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['path', 'criterion', 'content'],
    properties: {
      path: { type: 'string' },
      criterion: { type: 'string' },
      content: { type: 'string' },
    },
  },
} as const;

export const MAX_HIDDEN_TESTS = 5;
const MAX_TEST_BYTES = 20_000;
// 隠しテストを置いてはいけない場所 (工場と CI の設定、依存)
const NEVER = ['.github/**', '.glaictory/**', '.glaictory-*/**', '**/node_modules/**', '.git/**'];

// レビュー役の出力の hidden_tests を確かめる。既にあるファイルは上書きしない (exists で判定)
export function validateHiddenTests(raw: unknown, exists: (path: string) => boolean): { tests: HiddenTest[]; rejected: string[] } {
  const list = Array.isArray(raw) ? raw : [];
  const tests: HiddenTest[] = [];
  const rejected: string[] = [];
  for (const x of list.slice(0, MAX_HIDDEN_TESTS)) {
    const o = (x ?? {}) as Record<string, unknown>;
    const path = String(o.path ?? '').trim().replace(/^\.\//, '');
    const content = String(o.content ?? '');
    const why =
      path === '' ? 'パスが空'
      : path.startsWith('/') || path.split('/').includes('..') || path.includes('\\') ? 'リポジトリの外を指す'
      : !/^[\w./@+-]+$/.test(path) ? '使えない文字がある'
      : matchAny(path, NEVER) ? '置いてはいけない場所'
      : !/(^|[/._-])(tests?|spec|__tests__)([/._-]|$)/i.test(path) ? 'テストのファイルに見えない'
      : exists(path) ? '既にあるファイル'
      : tests.some((t) => t.path === path) ? '同じパスが 2 回'
      : content.trim() === '' ? '中身が空'
      : Buffer.byteLength(content) > MAX_TEST_BYTES ? '大きすぎる'
      : null;
    if (why) {
      rejected.push(`${path || '(空)'}: ${why}`);
      continue;
    }
    tests.push({ path, criterion: String(o.criterion ?? '').replace(/\s+/g, ' ').trim().slice(0, 300), content });
  }
  return { tests, rejected };
}

// 隠しテストを走らせた結果
//   passed  : 隠しテストを置いて、検証コマンドが全部通った
//   failed  : 隠しテストを置くと落ち、外すと通る → 受け入れ条件を満たしていない
//   broken  : 隠しテストを外しても落ちる → 隠しテストのせいとは言えない (検証コマンドかリポジトリの問題)
//   skipped : 隠しテストがない (書けなかった・全部はじいた)
export type HiddenRun = {
  status: 'passed' | 'failed' | 'broken' | 'skipped';
  tests: HiddenTest[];
  rejected: string[];
  verify: VerifyResult[];
};

export function judgeHidden(tests: HiddenTest[], rejected: string[], withTests: VerifyResult[], without: VerifyResult[] | null): HiddenRun {
  if (tests.length === 0) return { status: 'skipped', tests, rejected, verify: [] };
  const ok = (v: VerifyResult[]) => v.length > 0 && v.every((r) => r.exit === 0);
  const status = ok(withTests) ? 'passed' : without !== null && ok(without) ? 'failed' : 'broken';
  return { status, tests, rejected, verify: withTests };
}

// 落ちたときの指摘。テストの中身と出力を見せる (直し役が直せるように)
export function hiddenFindings(run: HiddenRun): Finding[] {
  if (run.status !== 'failed') return [];
  const failed = run.verify.filter((v) => v.exit !== 0);
  const output = failed.map((v) => `$ ${v.command}\n${v.tail.slice(-1200)}`).join('\n\n').replace(/```/g, "'''");
  return run.tests.slice(0, 3).map((t, i) => ({
    path: t.path,
    line: 0,
    end_line: 0,
    severity: 'must' as const,
    title: `隠しテストが落ちた: ${t.criterion || '受け入れ条件'}`.slice(0, 120),
    body: [
      'レビュー役が受け入れ条件から別に書いたテスト (実装役は見ていない) を置いて検証コマンドを実行すると落ち、外すと通った。条件を満たしていない可能性が高い。テストはコミットされていないので、同じ確かめ方のテストを足して直す。',
      '',
      `テスト \`${t.path}\`:`,
      '```',
      t.content.replace(/```/g, "'''").slice(0, 2500),
      '```',
      ...(i === 0 ? ['', '出力 (最後の部分):', '```', output.slice(-2500), '```'] : []),
    ].join('\n'),
    suggestion: '',
  }));
}

// レビューの本文に足す 1 行
export function hiddenNote(run: HiddenRun | null): string {
  if (!run) return '';
  const n = run.tests.length;
  const rej = run.rejected.length > 0 ? ` (はじいたもの ${run.rejected.length} 個: ${run.rejected.join('、').slice(0, 200)})` : '';
  if (run.status === 'skipped') return `隠しテスト: 書かれなかった${rej}。`;
  if (run.status === 'passed') return `隠しテスト: 受け入れ条件から別に書いた ${n} 個を置いて検証コマンドを実行し、すべて通った${rej}。`;
  if (run.status === 'failed') return `隠しテスト: 受け入れ条件から別に書いた ${n} 個を置くと検証コマンドが落ちた (外すと通る)。must の指摘にした${rej}。`;
  return `隠しテスト: 検証コマンドが隠しテストなしでも落ちるので、判定に使わなかった${rej}。`;
}

// ---- レビュー役のモデル ----

export type ReviewModel = { model: string; risk: 'low' | 'high'; reason: string };

// 小さく安全な工場の PR だけ軽いモデル (models.review_low) にする。それ以外は models.review
export function pickReviewModel(o: { config: Config; mode: 'factory' | 'human'; size: string | null; diff: string }): ReviewModel {
  const high = (reason: string): ReviewModel => ({ model: o.config.models.review, risk: 'high', reason });
  if (o.config.models.reviewLow === o.config.models.review) return high('軽いモデルを使わない設定');
  if (o.mode !== 'factory') return high('人の PR');
  if (o.size !== 'S') return high(`大きさが ${o.size ?? '不明'}`);
  const files = patchFiles(o.diff);
  const { added, removed } = patchStat(o.diff);
  const lines = added + removed;
  const { maxLines, maxFiles } = o.config.autoMerge;
  if (lines > maxLines) return high(`変更が ${lines} 行 (${maxLines} 行より多い)`);
  if (files.length > maxFiles) return high(`ファイルが ${files.length} 個 (${maxFiles} 個より多い)`);
  const denied = files.filter((f) => matchAny(f, o.config.denyPaths));
  if (denied.length > 0) return high(`触ってはいけない場所 (${denied.slice(0, 3).join(', ')})`);
  return { model: o.config.models.reviewLow, risk: 'low', reason: `大きさ S、${lines} 行・${files.length} ファイルで、触ってはいけない場所なし` };
}
