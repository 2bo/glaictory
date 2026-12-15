import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prMeta, withPrMeta } from '../src/build.ts';
import { run } from '../src/cli-judge.ts';
import type { Env } from '../src/cli-design.ts';
import { type Config, DEFAULT_CONFIG } from '../src/config.ts';
import { approve, type CardData, renderCard, validateDesign } from '../src/design.ts';
import { type Comment, GitHub } from '../src/github.ts';
import { judge, type JudgeInput, renderJudge } from '../src/judge.ts';

const good: JudgeInput = {
  factoryPr: true,
  entry: 'build',
  size: 'S',
  additions: 40,
  deletions: 10,
  files: ['src/a.ts', 'src/a.test.ts'],
  isPrivate: true,
  draft: false,
  mergeable: true,
  labels: [],
  reviewState: 'success',
  verify: { total: 3, failed: 0 },
  ci: [],
  reverts: [],
};

test('判定: 条件が全部そろったときだけマージしてよい', () => {
  assert.equal(judge(good, DEFAULT_CONFIG).ok, true);
  const no = (over: Partial<JudgeInput>, re: RegExp) => {
    const v = judge({ ...good, ...over }, DEFAULT_CONFIG);
    assert.equal(v.ok, false, JSON.stringify(over));
    assert.ok(v.checks.some((c) => !c.ok && re.test(c.text)), `${re} が理由にない: ${JSON.stringify(v.checks)}`);
  };
  no({ factoryPr: false }, /人の PR/);
  no({ entry: 'build-only' }, /実装だけ/);
  no({ entry: null }, /目印がない/);
  no({ size: 'M' }, /大きさ M/);
  no({ size: null }, /分からない/);
  no({ additions: 90, deletions: 20 }, /110 行 \(上限 100、private\)/);
  no({ files: ['a', 'b', 'c', 'd', 'e', 'f'] }, /6 ファイル/);
  no({ files: ['.github/workflows/ci.yml'] }, /deny_paths/);
  no({ files: ['yarn.lock'] }, /deny_paths/);
  no({ reviewState: 'pending' }, /レビューが ✓ でない/);
  no({ reviewState: null }, /レビューが ✓ でない \(なし\)/);
  no({ verify: { total: 3, failed: 1 } }, /1 本通らなかった/);
  no({ verify: null }, /分からない/);
  no({ ci: null }, /Checks の読み取り権限/);
  no({ ci: [{ name: 'test', state: 'pending' }] }, /test \(pending\)/);
  no({ draft: true }, /下書き/);
  no({ mergeable: false }, /競合/);
  no({ mergeable: null }, /計算中/);
  no({ labels: ['glaictory:hold'] }, /hold/);
  no({ reverts: [3, 7] }, /ブレーカー: 直近 7 日で工場の PR が 2 件 revert された \(#3, #7\)/);
  no({ reverts: null }, /revert を数えられなかった/);
  assert.equal(judge({ ...good, reverts: [3] }, DEFAULT_CONFIG).ok, true, '1 件なら止めない');
  // public なら上限は max_lines
  assert.equal(judge({ ...good, isPrivate: false, additions: 150 }, DEFAULT_CONFIG).ok, true);
  // 必須の CI を名前で
  const c: Config = { ...DEFAULT_CONFIG, checks: ['test'] };
  assert.equal(judge({ ...good, ci: [] }, c).ok, false);
  assert.equal(judge({ ...good, ci: [{ name: 'test', state: 'success' }, { name: 'lint', state: 'failure' }] }, c).ok, true);
});

test('判定の文: 観察モードではマージしないと書く', () => {
  const v = judge(good, DEFAULT_CONFIG);
  assert.match(renderJudge(v, 'observe', false), /観察モードなのでマージはしない/);
  assert.match(renderJudge(v, 'on', true), /自動マージした/);
  assert.match(renderJudge(judge({ ...good, size: 'M' }, DEFAULT_CONFIG), 'observe', false), /自動マージしない[\s\S]*❌ 大きさ M/);
});

test('PR の本文の目印は読み書きできる', () => {
  const b = withPrMeta('本文', { entry: 'build', verifyTotal: 3, verifyFailed: 0 });
  assert.deepEqual(prMeta(b), { entry: 'build', verifyTotal: 3, verifyFailed: 0 });
  const b2 = withPrMeta(b, { entry: 'build', verifyTotal: 3, verifyFailed: 2 });
  assert.equal(prMeta(b2)?.verifyFailed, 2);
  assert.equal(b2.match(/glaictory:meta/g)?.length, 1);
  assert.equal(prMeta('なし'), null);
});

// ---- run (GitHub の偽物) ----

const design = validateDesign({
  size: 'S', summary: 's', approach: [], files: [], mermaid: '', acceptance_criteria: ['x'], verify_commands: [], questions: [], risks: [], split: [],
});
const card: CardData = approve({ v: 1, state: 'awaiting', round: 1, design }, 'alice', 'now');

function fake(over: { mergeable?: boolean | null; review?: string; checks403?: boolean; commits?: { sha: string; commit: { message: string } }[] } = {}) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const comments: Record<number, Comment[]> = { 5: [{ id: 1, body: renderCard(card), user: { login: 'glaictory[bot]', type: 'Bot' } }], 6: [] };
  let pullReads = 0;
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (method === 'GET' && path === '/repos/alice/app/pulls/6') {
      pullReads++;
      return json({
        number: 6, html_url: 'u', title: 'テストを足す', state: 'open', head: { ref: 'glaictory/issue-5', sha: 'abc', repo: { full_name: 'alice/app' } },
        body: withPrMeta('本文', { entry: 'build', verifyTotal: 3, verifyFailed: 0 }), additions: 30, deletions: 5, draft: false,
        mergeable: pullReads === 1 && over.mergeable === undefined ? null : (over.mergeable ?? true), labels: [],
      });
    }
    if (method === 'GET' && path.includes('/pulls/6/files')) return json([{ filename: 'src/a.ts' }, { filename: 'src/a.test.ts' }]);
    if (method === 'GET' && path === '/repos/alice/app') return json({ private: true });
    if (method === 'GET' && path.endsWith('/commits/abc/status')) return json({ statuses: [{ context: 'glaictory/review', state: over.review ?? 'success' }] });
    if (method === 'GET' && path.includes('/commits/abc/check-runs')) {
      return over.checks403 ? json({ message: 'Resource not accessible by integration' }, 403) : json({ check_runs: [{ name: 'glaictory / judge', status: 'in_progress', conclusion: null }] });
    }
    if (method === 'GET' && path.includes('/repos/alice/app/commits?since=')) return json(over.commits ?? []);
    if (method === 'GET' && /\/commits\/[0-9a-f]+\/pulls$/.test(path)) return json([{ number: 2, head: { ref: 'glaictory/issue-1' } }]);
    if (method === 'GET' && path === '/repos/alice/app/pulls/4') return json({ number: 4, head: { ref: 'glaictory/issue-3' }, body: '' });
    if (method === 'PUT' && path.endsWith('/pulls/6/merge')) return json({ merged: true, sha: 'm1' });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    const n = Number(/\/issues\/(\d+)\//.exec(path)?.[1]);
    if (method === 'GET' && path.includes('/comments')) return json(comments[n] ?? []);
    if (method === 'POST' && path.endsWith('/comments')) {
      const c = { id: 100 + calls.length, body: body.body, user: { login: 'glaictory[bot]', type: 'Bot' } };
      (comments[n] ??= []).push(c);
      return json(c, 201);
    }
    if (method === 'PATCH' && path.includes('/issues/comments/')) {
      const all = Object.values(comments).flat();
      const c = all.find((x) => x.id === Number(path.split('/').pop()))!;
      c.body = body.body;
      return json(c);
    }
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  return { gh: new GitHub('t', 'alice/app', f), calls, comments };
}

const env = (mode: 'observe' | 'on' | 'off'): Env => ({
  repo: 'alice/app', number: 6, token: 't', actor: 'glaictory[bot]', commentBody: '',
  config: { ...DEFAULT_CONFIG, autoMerge: { ...DEFAULT_CONFIG.autoMerge, mode } },
});

test('run: 観察モードは判定を書くだけ。2 回目は同じコメントを書き換える。工場自身の CI は数えない', async () => {
  const f = fake();
  const r = await run(env('observe'), f.gh, 0);
  assert.equal(r?.verdict.ok, true, JSON.stringify(r?.verdict.checks));
  assert.equal(r?.merged, false);
  assert.ok(!f.calls.some((c) => c.method === 'PUT'));
  assert.match(f.comments[6]?.[0]?.body ?? '', /観察モード/);
  await run(env('observe'), f.gh, 0);
  assert.equal(f.comments[6]?.length, 1, '判定のコメントは 1 つ');
});

test('run: on なら全部そろったときだけマージしてブランチを消す。off は何もしない。CI が読めなければマージしない', async () => {
  const f = fake();
  const r = await run(env('on'), f.gh, 0);
  assert.equal(r?.merged, true);
  assert.ok(f.calls.some((c) => c.method === 'PUT' && c.body?.merge_method === 'squash' && c.body?.sha === 'abc'));
  assert.ok(f.calls.some((c) => c.method === 'DELETE' && c.path.includes('/git/refs/heads/glaictory/issue-5')));
  assert.ok(f.calls.some((c) => c.method === 'DELETE' && c.path.includes('/issues/5/labels/')));
  assert.match(f.comments[6]?.[0]?.body ?? '', /自動マージした/);

  const g = fake({ review: 'pending' });
  assert.equal((await run(env('on'), g.gh, 0))?.merged, false);
  assert.ok(!g.calls.some((c) => c.method === 'PUT'));

  const h = fake({ checks403: true });
  const v = await run(env('on'), h.gh, 0);
  assert.equal(v?.merged, false);
  assert.match(h.comments[6]?.[0]?.body ?? '', /Checks の読み取り権限/);

  // ブレーカー: revert のコミットと Revert ボタンの PR が 1 件ずつ → 2 件で止まる
  const b = fake({
    commits: [
      { sha: 'r1', commit: { message: 'Revert "x"\n\nThis reverts commit 1234567abc.' } },
      { sha: 'r2', commit: { message: 'Revert "y" (#9)\n\nReverts alice/app#4' } },
      { sha: 'r3', commit: { message: 'ふつうのコミット' } },
    ],
  });
  const br = await run(env('on'), b.gh, 0);
  assert.equal(br?.merged, false);
  assert.match(b.comments[6]?.[0]?.body ?? '', /ブレーカー.*#2, #4/);

  const k = fake();
  assert.equal(await run(env('off'), k.gh, 0), null);
  assert.equal(k.calls.length, 0);
});
