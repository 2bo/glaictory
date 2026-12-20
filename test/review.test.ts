import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Env } from '../src/cli-design.ts';
import { claudeArgs, decideNext, fixPrepare, fixPublish, issueOf, prepare, publish } from '../src/cli-review.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { approve, type CardData, renderCard, validateDesign } from '../src/design.ts';
import { type Comment, GitHub, type Pull, type Review } from '../src/github.ts';
import { diffRightLines, fixTask, needsFix, renderReview, roundsSoFar, validateReview } from '../src/review.ts';

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1..2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = b;',
  ' export { a };',
  '@@ -10,2 +11,2 @@',
  ' x',
  '+y',
  'diff --git a/gone.ts b/gone.ts',
  '--- a/gone.ts',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  '',
].join('\n');

const finding = (over: Record<string, unknown> = {}) => ({
  path: 'src/a.ts',
  line: 2,
  end_line: 0,
  severity: 'must',
  title: '`b` の値が違う',
  body: '@alice が決めた値は 2',
  suggestion: 'const b = 2;',
  ...over,
});

test('差分で右側に出ている行を集める', () => {
  const m = diffRightLines(DIFF);
  assert.deepEqual([...(m.get('src/a.ts') ?? [])], [1, 2, 3, 4, 11, 12]);
  assert.equal(m.has('gone.ts'), false);
});

test('レビューの検証と描画: 差分の外は本文へ、メンションは無害に、提案は suggestion に', () => {
  const r = validateReview({
    summary: 'おおむねよい',
    findings: [finding(), finding({ line: 50, severity: 'nit', title: '外', suggestion: '' }), finding({ line: 2, end_line: 3, severity: 'should' }), finding({ severity: 'weird' })],
  });
  assert.equal(r.findings[3]?.severity, 'should');
  const out = renderReview(r, { round: 1, maxRounds: 3, lines: diffRightLines(DIFF), next: 'fix' });
  assert.equal(out.comments.length, 3);
  assert.ok(out.comments[0]?.body.includes('```suggestion\nconst b = 2;\n```'));
  assert.ok(out.comments[0]?.body.includes('@​alice'));
  assert.deepEqual([out.comments[1]?.start_line, out.comments[1]?.line], [2, 3]);
  assert.ok(out.body.includes('<!-- glaictory:review round=1 -->'));
  assert.ok(out.body.includes('差分の外への指摘'));
  assert.ok(out.body.includes('`src/a.ts:50`'));
  assert.ok(out.body.includes('直し役'));
  assert.throws(() => validateReview({ summary: 'x', findings: [{ ...finding(), path: '' }] }), /path/);
});

test('周回の数え方と次の決め方', () => {
  const rv = (body: string, type = 'Bot') => ({ body, user: { type } });
  assert.equal(roundsSoFar([rv('<!-- glaictory:review round=1 -->'), rv('<!-- glaictory:review round=2 -->'), rv('<!-- glaictory:review round=9 -->', 'User')]), 2);
  const must = validateReview({ summary: 's', findings: [finding()] });
  const nit = validateReview({ summary: 's', findings: [finding({ severity: 'nit' })] });
  assert.equal(needsFix(nit), false);
  const d = (o: Partial<Parameters<typeof decideNext>[0]>) => decideNext({ entry: 'review', mode: 'factory', result: must, round: 1, maxRounds: 3, ...o });
  assert.equal(d({}), 'fix');
  assert.equal(d({ round: 3 }), 'limit');
  assert.equal(d({ result: nit }), 'done');
  assert.equal(d({ mode: 'human' }), 'human');
  assert.equal(d({ entry: 'review-only' }), 'only');
  assert.ok(!fixTask(validateReview({ summary: 's', findings: [finding(), finding({ severity: 'nit', title: 'こまかい' })] })).includes('こまかい'));
});

test('claude_args: レビュー役は読むだけで、モデルは review の設定', () => {
  const a = claudeArgs(DEFAULT_CONFIG);
  assert.match(a, /--model opus/);
  assert.match(a, /--allowedTools Read,Glob,Grep /);
  assert.match(a, /--disallowedTools Bash,Edit,Write/);
});

// ---- GitHub の偽物 ----

const design = validateDesign({
  size: 'S', summary: '挨拶', approach: [], files: [], mermaid: '', acceptance_criteria: ['挨拶が日本語'], verify_commands: ['true'], questions: [], risks: [], split: [],
});
const card: CardData = approve({ v: 1, state: 'awaiting', round: 1, design }, 'alice', '2026-12-15 00:00 UTC');

function fake(pr: Pull, reviews: Review[] = []) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const comments: Record<number, Comment[]> = { 3: [{ id: 1, body: renderCard(card), user: { login: 'glaictory[bot]', type: 'Bot' } }], [pr.number]: [] };
  let failLines = false;
  const prComments: { id: number; body: string; pull_request_review_id: number | null; in_reply_to_id?: number; user: { login: string; type: string } }[] = [];
  const resolved: string[] = [];
  const statuses: { sha: string; state: string; description: string; context: string }[] = [];
  const minimized: string[] = [];
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (method === 'GET' && /\/pulls\/\d+$/.test(path)) return json(pr);
    if (method === 'GET' && /\/pulls\/\d+\/comments/.test(path)) return json(prComments);
    if (method === 'POST' && path.endsWith('/replies')) {
      const c = { id: 900 + calls.length, body: body.body, pull_request_review_id: null, in_reply_to_id: Number(path.split('/').at(-2)), user: { login: 'glaictory[bot]', type: 'Bot' } };
      prComments.push(c);
      return json(c, 201);
    }
    if (method === 'POST' && path.includes('/statuses/')) {
      statuses.push({ sha: path.split('/').pop() as string, ...body });
      return json({}, 201);
    }
    if (method === 'POST' && path === '/graphql') {
      if (String(body.query).includes('minimizeComment')) {
        minimized.push(body.variables.id);
        return json({ data: { minimizeComment: { minimizedComment: { isMinimized: true } } } });
      }
      if (String(body.query).includes('resolveReviewThread')) {
        resolved.push(body.variables.t);
        return json({ data: { resolveReviewThread: { thread: { id: body.variables.t } } } });
      }
      const nodes = prComments.filter((c) => !c.in_reply_to_id).map((c) => ({ id: `T${c.id}`, isResolved: false, comments: { nodes: [{ databaseId: c.id }] } }));
      return json({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
    }
    if (method === 'GET' && path.includes('/reviews')) return json(reviews);
    if (method === 'POST' && path.endsWith('/reviews')) {
      if (failLines && body.comments.length > 0) return json({ message: 'Unprocessable' }, 422);
      const r = { id: reviews.length + 1, body: body.body, event: body.event, html_url: `https://github.com/alice/app/pull/4#review-${reviews.length + 1}`, user: { login: 'glaictory[bot]', type: 'Bot' } };
      reviews.push(r);
      return json(r);
    }
    const n = Number(/\/issues\/(\d+)\//.exec(path)?.[1]);
    if (method === 'GET' && path.includes('/comments')) return json(comments[n] ?? []);
    if (method === 'POST' && path.endsWith('/comments')) {
      const c = { id: 100 + calls.length, body: body.body, user: { login: 'glaictory[bot]', type: 'Bot' } };
      (comments[n] ??= []).push(c);
      return json(c, 201);
    }
    if (method === 'POST' && path.endsWith('/labels')) return json([]);
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  return { gh: new GitHub('t', 'alice/app', f), calls, comments, reviews, prComments, resolved, statuses, minimized, failLines: () => { failLines = true; } };
}

const env = (n: number): Env => ({ repo: 'alice/app', number: n, token: 't', config: DEFAULT_CONFIG, actor: 'alice', commentBody: '' });

function repoWithPr() {
  const root = mkdtempSync(join(tmpdir(), 'glaictory-review-'));
  const sh = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' });
  const remote = join(root, 'remote.git');
  sh(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const w = join(root, 'w');
  sh(root, 'clone', '-q', remote, w);
  const c = ['-c', 'user.name=t', '-c', 'user.email=t@x'];
  writeFileSync(join(w, 'a.txt'), 'hello\n');
  sh(w, 'add', '.');
  sh(w, ...c, 'commit', '-q', '-m', 'init');
  sh(w, 'push', '-q', 'origin', 'HEAD:main');
  sh(w, 'checkout', '-q', '-b', 'glaictory/issue-3');
  writeFileSync(join(w, 'a.txt'), 'こんにちは\n');
  sh(w, ...c, 'commit', '-qam', 'change');
  sh(w, 'push', '-q', 'origin', 'HEAD:glaictory/issue-3');
  const sha = sh(w, 'rev-parse', 'HEAD').trim();
  return { root, remote, w, sha, sh };
}

const pull = (sha: string, ref = 'glaictory/issue-3'): Pull => ({
  number: 4, html_url: 'https://github.com/alice/app/pull/4', title: '挨拶', state: 'open', user: { login: 'glaictory[bot]', type: 'Bot' },
  head: { ref, sha }, base: { ref: 'main' }, body: 'Closes #3',
});

test('prepare: 差分と PR の中身と設計を置く。工場が回す周回は上限で止める', async () => {
  const r = repoWithPr();
  const cwd = process.cwd();
  process.chdir(r.w);
  try {
    const f = fake(pull(r.sha));
    const p = await prepare(env(4), f.gh, { cwd: r.w, byBot: true });
    assert.deepEqual([p.proceed, p.round, p.mode, p.headRef], [true, 1, 'factory', 'glaictory/issue-3']);
    assert.match(readFileSync('.glaictory-run/diff.patch', 'utf8'), /\+こんにちは/);
    assert.match(readFileSync('.glaictory-run/pr.md', 'utf8'), /もとの設計[\s\S]*挨拶が日本語/);
    const done = [1, 2, 3].map((i) => ({ id: i, body: `<!-- glaictory:review round=${i} -->`, user: { login: 'glaictory[bot]', type: 'Bot' } }));
    assert.match((await prepare(env(4), fake(pull(r.sha), [...done]).gh, { cwd: r.w, byBot: true })).reason, /上限/);
    assert.equal((await prepare(env(4), fake(pull(r.sha), [...done]).gh, { cwd: r.w, byBot: false })).round, 4, '人が付け直せばもう 1 周');
    assert.equal((await prepare(env(4), fake(pull(r.sha, 'feature/x')).gh, { cwd: r.w, byBot: false })).mode, 'human');
    assert.match((await prepare(env(4), fake(pull('other')).gh, { cwd: r.w, byBot: false })).reason, /更新された/);
  } finally {
    process.chdir(cwd);
  }
});

test('publish: レビューを書いてラベルを外す。行が通らなければ本文だけで書き直す。終わりなら issue に知らせる', async () => {
  const pr = pull('abc');
  const f = fake(pr);
  const json = JSON.stringify({ summary: 'ok', findings: [finding()] });
  // 前の失敗の知らせ (古い版の文) は、成功したら折りたたむ
  f.comments[4] = [
    { id: 50, node_id: 'IC_old', body: 'glaictory: レビュー役が結果を返さなかった。', user: { login: 'glaictory[bot]', type: 'Bot' } },
    { id: 51, node_id: 'IC_ok', body: 'glaictory: 実装して PR を出した', user: { login: 'glaictory[bot]', type: 'Bot' } },
  ];
  const next = (await publish(env(4), f.gh, { entry: 'review', reviewJson: json, round: 1, mode: 'factory', headSha: 'abc', diff: DIFF, runUrl: '', why: '' }))?.next;
  assert.equal(next, 'fix');
  assert.deepEqual(f.minimized, ['IC_old']);
  assert.deepEqual(f.statuses.map((x) => [x.sha, x.state, x.context]), [['abc', 'pending', 'glaictory/review']]);
  assert.equal((f.reviews.at(-1) as { event?: string }).event, 'COMMENT', '工場の PR は承認しない');
  const post = f.calls.find((c) => c.method === 'POST' && c.path.endsWith('/reviews'));
  assert.equal(post?.body?.event, 'COMMENT');
  assert.equal(post?.body?.commit_id, 'abc');
  assert.equal((post?.body?.comments as unknown[]).length, 1);
  assert.ok(f.calls.some((c) => c.method === 'DELETE' && c.path.includes('/issues/4/labels/glaictory%3Areview')));

  const g = fake(pr);
  g.failLines();
  const nit = JSON.stringify({ summary: 'ok', findings: [finding({ severity: 'nit' })] });
  assert.equal((await publish(env(4), g.gh, { entry: 'review', reviewJson: nit, round: 1, mode: 'factory', headSha: 'abc', diff: DIFF, runUrl: '', why: '' }))?.next, 'done');
  assert.equal(g.reviews.length, 1);
  assert.ok(g.reviews[0]?.body?.includes('差分の外への指摘'));
  assert.match(g.comments[3]?.at(-1)?.body ?? '', /直すべき指摘はなくなった.*pull\/4/);
  assert.deepEqual(g.statuses.map((x) => x.state), ['success']);
  assert.match(g.statuses[0]?.description ?? '', /nit 1 個/);

  const h = fake(pull('abc', 'feature/x'));
  assert.equal((await publish(env(4), h.gh, { entry: 'review', reviewJson: json, round: 1, mode: 'human', headSha: 'abc', diff: DIFF, runUrl: '', why: '' }))?.next, 'human');
  assert.equal(h.comments[3]?.length, 1, '人の PR では issue に書かない');
  assert.equal((h.reviews.at(-1) as { event?: string }).event, 'COMMENT', '直すべき指摘があれば承認しない');
  assert.equal(h.statuses.length, 0, '人の PR にはチェックを付けない');
  const k = fake(pull('abc', 'feature/x'));
  await publish(env(4), k.gh, { entry: 'review', reviewJson: nit, round: 1, mode: 'human', headSha: 'abc', diff: DIFF, runUrl: '', why: '' });
  assert.equal((k.reviews.at(-1) as { event?: string }).event, 'APPROVE', 'nit だけの人の PR は承認する');
  assert.equal(issueOf(pull('x', 'feature/x')), null);
});

test('publish: 隠しテストが落ちたら must の指摘を足して直しに回す。要約にモデルと結果を書く', async () => {
  const f = fake(pull('abc'));
  const nit = JSON.stringify({ summary: 'よい', findings: [finding({ severity: 'nit' })], hidden_tests: [] });
  const hidden = {
    status: 'failed' as const,
    tests: [{ path: 'test/a.glaictory-hidden.test.ts', criterion: '雪のコードが Snow になる', content: "test('x', () => {})" }],
    rejected: [],
    verify: [{ command: 'npm test', exit: 1, seconds: 3, tail: 'AssertionError: expected Unknown' }],
  };
  const out = await publish(env(4), f.gh, { entry: 'review', reviewJson: nit, round: 1, mode: 'factory', headSha: 'abc', diff: DIFF, runUrl: '', why: '', hidden, model: 'sonnet', risk: '大きさ S' });
  assert.equal(out?.next, 'fix');
  assert.equal(out?.result.findings.length, 2);
  assert.equal(out?.result.findings[1]?.severity, 'must');
  assert.match(out?.result.findings[1]?.body ?? '', /expected Unknown/);
  assert.match(out?.result.summary ?? '', /レビュー役: sonnet \(大きさ S\)。 隠しテスト: .*落ちた/);
  const body = f.reviews.at(-1)?.body ?? '';
  assert.match(body, /<details><summary>詳しく<\/summary>/);
  assert.match(body, /```\ntest\('x'/);
});

test('fix: 指摘と設計を渡し、直しを工場のブランチに積んで push し、もう一度レビューに回す', async () => {
  const r = repoWithPr();
  const cwd = process.cwd();
  process.chdir(r.w);
  try {
    const f = fake(pull(r.sha), [{ id: 1, body: '<!-- glaictory:review round=1 -->', user: { login: 'glaictory[bot]', type: 'Bot' } }]);
    const findings = [
      finding({ path: 'a.txt', line: 1, title: '句点がない' }),
      finding({ path: 'a.txt', line: 1, severity: 'should', title: '敬体にする' }),
      finding({ path: 'a.txt', line: 1, severity: 'nit', title: 'こまかい' }),
      finding({ path: 'b.txt', line: 9, severity: 'should', title: '差分の外' }),
    ];
    const review = JSON.stringify({ summary: 's', findings });
    // 1 周目のレビューの行コメント (差分の中の 3 つ)。F4 は本文に回った
    for (const id of [1, 2, 3]) f.prComments.push({ id: 10 + id, body: `<!-- glaictory:finding ${id} -->\n**F${id}**`, pull_request_review_id: 1, user: { login: 'glaictory[bot]', type: 'Bot' } });
    assert.equal((await fixPrepare(env(4), f.gh, review)).proceed, true);
    const task = readFileSync('.glaictory-run/task.md', 'utf8');
    assert.match(task, /F1 \[must\] 句点がない[\s\S]*F2 \[should\][\s\S]*F4 \[should\][\s\S]*もとの設計/);
    assert.ok(!task.includes('こまかい'), 'nit は渡さない');
    assert.equal((await fixPrepare(env(4), fake(pull(r.sha, 'feature/x')).gh, review)).proceed, false);

    // 直し役の変更をパッチにする
    const work = join(r.root, 'fixwork');
    r.sh(r.root, 'clone', '-q', '-b', 'glaictory/issue-3', r.remote, work);
    writeFileSync(join(work, 'a.txt'), 'こんにちは。\n');
    r.sh(work, 'add', '-A');
    const patch = r.sh(work, 'diff', '--cached', '--binary');
    const target = join(r.root, 'target');
    r.sh(r.root, 'clone', '-q', '-b', 'glaictory/issue-3', r.remote, target);
    const committer = { name: 'glaictory[bot]', email: '1+glaictory[bot]@users.noreply.github.com' };
    const report = {
      summary: '句点を足した',
      changes: ['F1 句点を足した'],
      responses: [
        { id: 1, status: 'fixed', note: '句点を足した' },
        { id: 2, status: 'not_fixed', note: '常体はこのリポジトリの作法' },
        { id: 4, status: 'not_fixed', note: 'この PR の範囲外' },
      ],
      notes: [],
      blocked: '',
    };
    const base = { reviewJson: review, verify: [], runUrl: '', why: '', cwd: target, committer };
    const ok = await fixPublish(env(4), f.gh, { ...base, resultJson: JSON.stringify(report), patch });
    assert.equal(ok, true);
    assert.equal(r.sh(r.root, '--git-dir', r.remote, 'show', 'glaictory/issue-3:a.txt'), 'こんにちは。\n');
    assert.match(r.sh(r.root, '--git-dir', r.remote, 'log', '--format=%s', 'glaictory/issue-3'), /^レビューの指摘を直す \(1 周目\)\nchange\ninit/);
    // 行コメントへの返信: 直した / 直さなかった (理由) / nit
    const replies = f.prComments.filter((c) => c.in_reply_to_id);
    assert.deepEqual(replies.map((c) => c.in_reply_to_id), [11, 12, 13]);
    assert.match(replies[0]?.body ?? '', /✅ 直した \([0-9a-f]{7}\)。句点を足した/);
    assert.match(replies[1]?.body ?? '', /↩️ 直さなかった。理由: 常体はこのリポジトリの作法/);
    assert.match(replies[2]?.body ?? '', /nit なので、今回は直していない/);
    assert.deepEqual(f.resolved, ['T11'], '直したものだけスレッドを閉じる');
    const summary = f.comments[4]?.at(-1)?.body ?? '';
    assert.match(summary, /直した 1 個、直さなかった 2 個/);
    assert.match(summary, /差分の外の指摘:\n- F4: ↩️ 直さなかった。理由: この PR の範囲外/);
    assert.ok(f.calls.some((c) => c.method === 'POST' && c.path.endsWith('/issues/4/labels')));
    // 変更なしなら push せず、理由は行コメントに返して issue に知らせる
    const before = f.prComments.length;
    const none = { ...report, responses: [{ id: 1, status: 'not_fixed', note: '指摘が誤り' }] };
    assert.equal(await fixPublish(env(4), f.gh, { ...base, resultJson: JSON.stringify(none), patch: '' }), false);
    assert.match(f.comments[4]?.at(-1)?.body ?? '', /変えなかった/);
    assert.ok(f.prComments.slice(before).some((c) => /理由: 指摘が誤り/.test(c.body)));
  } finally {
    process.chdir(cwd);
  }
});
