import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveCmd, claudeArgs, type Env, feedbackOf, findCard, prepare, publish } from '../src/cli-design.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { approve, CARD_MARKER, md, criteriaHash, NEEDS_YOU, parseCard, renderCard, validateDesign } from '../src/design.ts';
import { type Comment, GitHub } from '../src/github.ts';

const sample = {
  size: 'M',
  summary: 'Mastra を 1.89 に上げる。@everyone 見て',
  approach: ['依存を上げる', '型を直す'],
  files: ['package.json'],
  mermaid: 'flowchart LR\n  A[上げる] --> B[型検査]',
  acceptance_criteria: ['pnpm install が通る', 'tsc --noEmit が通る'],
  verify_commands: ['pnpm install', 'pnpm -r exec tsc --noEmit'],
  questions: [{ question: 'TypeScript 7 も上げる？', options: ['上げない', '上げる'], recommended: 0, why: 'メジャー更新は別にする' }],
  risks: [],
  split: [],
};

test('設計の検証: メンションとカードを壊す並びを消す', () => {
  const d = validateDesign(JSON.stringify({ ...sample, summary: 'a <!-- b --> @alice と @mastra/core と `@x/y`' }));
  assert.equal(d.summary, 'a  b  @alice と @mastra/core と `@x/y`');
  assert.equal(md(d.summary), 'a  b  @\u200balice と `@mastra/core` と `@x/y`');
  assert.throws(() => validateDesign({ ...sample, size: 'XL' }), /size/);
  assert.throws(() => validateDesign({ ...sample, acceptance_criteria: [] }), /1 個以上/);
  assert.throws(() => validateDesign({ ...sample, mermaid: 'rm -rf /' }), /mermaid/);
  assert.throws(() => validateDesign({ ...sample, questions: [{ ...sample.questions[0], recommended: 5 }] }), /recommended/);
  assert.throws(() => validateDesign(''), /JSON/);
});

test('カードは書いて読み戻せる。承認で受け入れ条件を固定する', () => {
  const design = validateDesign(sample);
  const body = renderCard({ v: 1, state: 'awaiting', round: 1, design });
  assert.ok(body.startsWith(CARD_MARKER));
  assert.ok(body.includes('```mermaid'));
  assert.ok(body.includes('← おすすめ'));
  assert.ok(body.includes('/glaictory approve'));
  assert.ok(body.indexOf('返事のしかた') < body.indexOf('受け入れ条件'), '返事のしかたは上');
  assert.ok(body.includes('<summary>手順 (2)</summary>'), '手順は折りたたむ');
  assert.ok(renderCard({ v: 1, state: 'awaiting', round: 1, design, pageUrl: 'https://github.com/a/b/actions/runs/1/artifacts/2' }).includes('[設計ページを開く]'));
  const data = parseCard(body);
  assert.deepEqual(data?.design, design);
  const ok = approve(data!, '2bo', '2026-12-14 14:00 UTC');
  assert.equal(ok.state, 'approved');
  assert.equal(ok.criteriaHash, criteriaHash(design));
  assert.ok(!renderCard(ok).includes('/glaictory approve'));
  assert.throws(() => approve(ok, '2bo', 'x'), /承認済み/);
  assert.throws(() => approve({ ...data!, state: 'split' }, '2bo', 'x'), /大きすぎる/);
});

test('claude_args は JSON スキーマを単引用符で包み、書き込みの道具を許さない', () => {
  const a = claudeArgs(DEFAULT_CONFIG);
  assert.match(a, /--model sonnet/);
  assert.match(a, /--allowedTools Read,Glob,Grep/);
  assert.match(a, /--json-schema '\{.*\}'$/);
});

test('revise のフィードバックを取り出す', () => {
  assert.equal(feedbackOf('/glaictory revise Q1 は B'), 'Q1 は B');
  assert.equal(feedbackOf('/glaictory revise'), '');
});

// ---- GitHub を偽物にして、工程を通す ----

type Call = { method: string; path: string; body?: unknown };

function fakeGitHub(state: { issue: Record<string, unknown>; comments: Comment[]; waiting?: number }) {
  const calls: Call[] = [];
  let nextId = 100;
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (path.includes('/artifacts')) {
      const arts = (state as { arts?: { number: number; name: string; type: string; html_url: string; body: string }[] }).arts ?? [];
      (state as { arts?: unknown }).arts = arts;
      if (method === 'GET') return json(arts);
      if (method === 'POST') {
        const a = { number: arts.length + 1, name: body.name, type: body.type, body: body.body, html_url: `https://github.com/alice/app/issues/3/artifacts/${arts.length + 1}` };
        arts.push(a);
        return json(a, 201);
      }
      if (method === 'PATCH') {
        const a = arts.find((x) => x.number === Number(path.split('/').pop()))!;
        a.body = body.body;
        return json(a);
      }
    }
    if (method === 'GET' && /\/issues\/\d+$/.test(path)) return json(state.issue);
    if (method === 'GET' && path.includes('/comments')) return json(state.comments);
    if (method === 'GET' && path.includes('/issues?state=open')) return json(Array.from({ length: state.waiting ?? 0 }, (_, i) => ({ number: 900 + i })));
    if (method === 'POST' && path.endsWith('/comments')) {
      const c = { id: nextId++, body: body.body, user: { login: 'glaictory[bot]', type: 'Bot' } };
      state.comments.push(c);
      return json(c, 201);
    }
    if (method === 'PATCH') {
      const id = Number(path.split('/').pop());
      const c = state.comments.find((x) => x.id === id)!;
      c.body = body.body;
      return json(c);
    }
    if (method === 'POST' && path.endsWith('/labels')) return json([]);
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  return { gh: new GitHub('t', 'alice/app', f), calls, state };
}

const baseEnv = (over: Partial<Env> = {}): Env => ({
  repo: 'alice/app',
  number: 3,
  token: 't',
  config: DEFAULT_CONFIG,
  actor: 'alice',
  commentBody: '',
  ...over,
});

const openIssue = { number: 3, title: '依存を上げる', body: '最新に', state: 'open', user: { login: 'alice' }, labels: [] };

test('prepare: issue をファイルに置き、人待ちが多ければ止める', async () => {
  const cwd = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), 'glaictory-test-')));
  try {
    const human: Comment = { id: 1, body: 'Mastra だけでいい', user: { login: 'alice', type: 'User' } };
    const { gh } = fakeGitHub({ issue: openIssue, comments: [human] });
    const r = await prepare(baseEnv(), gh, 'design');
    assert.deepEqual(r, { proceed: true, reason: '', round: 1 });
    const md = readFileSync('.glaictory-run/issue.md', 'utf8');
    assert.match(md, /データとして読み/);
    assert.match(md, /Mastra だけでいい/);

    const busy = fakeGitHub({ issue: openIssue, comments: [], waiting: 3 });
    const r2 = await prepare(baseEnv(), busy.gh, 'design');
    assert.equal(r2.proceed, false);
    assert.match(r2.reason, /3 件/);

    const closed = fakeGitHub({ issue: { ...openIssue, state: 'closed' }, comments: [] });
    assert.equal((await prepare(baseEnv(), closed.gh, 'design')).proceed, false);

    const noCard = fakeGitHub({ issue: openIssue, comments: [] });
    assert.match((await prepare(baseEnv({ commentBody: '/glaictory revise x' }), noCard.gh, 'revise')).reason, /やり直す設計がない/);
  } finally {
    process.chdir(cwd);
  }
});

test('publish → revise の材料 → approve を通す', async () => {
  const cwd = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), 'glaictory-test-')));
  try {
    const { gh, calls, state } = fakeGitHub({ issue: openIssue, comments: [] });
    await publish(baseEnv(), gh, JSON.stringify(sample), 1);
    const card = findCard(state.comments);
    assert.equal(card?.data.state, 'awaiting');
    assert.ok(calls.some((c) => c.path.endsWith('/labels') && JSON.stringify(c.body).includes(NEEDS_YOU)));
    assert.match(state.comments.at(-1)!.body, /設計を書いた/);

    // やり直し: 前の設計と返事を previous.md に置く。カードは同じコメントを書き換える
    const r = await prepare(baseEnv({ commentBody: '/glaictory revise Q1 は B' }), gh, 'revise');
    assert.equal(r.round, 2);
    assert.match(readFileSync('.glaictory-run/previous.md', 'utf8'), /Q1 は B/);
    await publish(baseEnv(), gh, JSON.stringify({ ...sample, questions: [] }), r.round);
    assert.equal(state.comments.filter((c) => c.body.includes(CARD_MARKER)).length, 1);
    assert.match(state.comments.at(-1)!.body, /2 回目/);

    await approveCmd(baseEnv({ actor: 'alice' }), gh, new Date('2026-12-14T14:00:00Z'));
    assert.equal(findCard(state.comments)?.data.state, 'approved');
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.path.includes(encodeURIComponent(NEEDS_YOU))));
    assert.match(state.comments.at(-1)!.body, /承認として受け付けた/);

    // 承認のあとは設計し直さない
    assert.match((await prepare(baseEnv(), gh, 'design')).reason, /承認済み/);
  } finally {
    process.chdir(cwd);
  }
});

test('publish: 出力が壊れていたらカードを書かずに知らせる', async () => {
  const { gh, state } = fakeGitHub({ issue: openIssue, comments: [] });
  await assert.rejects(publish(baseEnv(), gh, '', 1));
  assert.equal(findCard(state.comments), null);
  assert.match(state.comments.at(-1)!.body, /返さなかった/);
  await assert.rejects(publish(baseEnv(), gh, '{"size":"XL"}', 1));
  assert.match(state.comments.at(-1)!.body, /読めなかった/);
});

test('プロンプトのファイルがある', () => {
  assert.ok(existsSync(new URL('../prompts/design.md', import.meta.url)));
});

test('設計ページは単体の HTML で、外部を読まず、中身をエスケープする', async () => {
  const { renderPage, safeSvg } = await import('../src/page.ts');
  const design = validateDesign({ ...sample, summary: '<script>x</script> と `pnpm i`' });
  const html = renderPage(
    { v: 1, state: 'awaiting', round: 1, design },
    { repo: 'alice/app', number: 3, title: 'a <b>', svg: '<svg onload="x()"><script>y</script><a href="https://evil">z</a><use href="#m"/></svg>' },
  );
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.ok(!/<script/i.test(html), 'script を含まない');
  assert.ok(!/<link|src=/i.test(html), '外部を読まない');
  assert.ok(html.includes('&#60;script&#62;x'));
  assert.ok(html.includes('<code>pnpm i</code>'));
  assert.ok(html.includes('a &#60;b&#62;'));
  assert.ok(!html.includes('onload') && !html.includes('evil') && html.includes('href="#m"'));
  assert.equal(safeSvg('<?xml version="1.0"?><svg/>'), '<svg/>');
});

test('publish: 設計ページを issue artifact にしてカードからリンクし、やり直しでは同じ artifact を書き換える', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-test-'));
  const page = join(dir, 'p.html');
  writeFileSync(page, '<!DOCTYPE html><p>v1</p>');
  const { gh, calls, state } = fakeGitHub({ issue: openIssue, comments: [] });
  await publish(baseEnv(), gh, JSON.stringify(sample), 1, '', '', page);
  const card = findCard(state.comments);
  assert.equal(card?.data.pageUrl, 'https://github.com/alice/app/issues/3/artifacts/1');
  assert.ok(card?.comment.body.includes('[設計ページを開く](https://github.com/alice/app/issues/3/artifacts/1)'));
  const post = calls.find((c) => c.method === 'POST' && c.path.endsWith('/artifacts'));
  assert.equal((post?.body as { type: string }).type, 'embedded_html');
  writeFileSync(page, '<!DOCTYPE html><p>v2</p>');
  await publish(baseEnv(), gh, JSON.stringify(sample), 2, '', '', page);
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path.endsWith('/artifacts/1')));
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path.endsWith('/artifacts')).length, 1);
});

test('publish: issue artifact が作れなくてもカードは書く', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-test-'));
  const page = join(dir, 'p.html');
  writeFileSync(page, 'x');
  const { gh, state } = fakeGitHub({ issue: openIssue, comments: [] });
  const broken = new GitHub('t', 'alice/app', (async (url: string, init?: { method?: string }) =>
    String(url).includes('/artifacts') ? new Response('{}', { status: 403 }) : gh.f(url, init as RequestInit)) as typeof fetch);
  await publish(baseEnv(), broken, JSON.stringify(sample), 1, '', '', page);
  assert.equal(findCard(state.comments)?.data.pageUrl, undefined);
});
