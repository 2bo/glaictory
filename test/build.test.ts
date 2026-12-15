import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUILD_DENY, branchFor, globToRegExp, matchAny, patchFiles, patchStat, renderPrBody, validateBuild } from '../src/build.ts';
import { claudeArgs, prepare, publish, runVerify } from '../src/cli-build.ts';
import { approveCmd, type Env } from '../src/cli-design.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { approve, type CardData, renderCard, validateDesign } from '../src/design.ts';
import { type Comment, GitHub } from '../src/github.ts';

const design = validateDesign({
  size: 'S',
  summary: '挨拶を変える',
  approach: ['hello.txt を書き換える'],
  files: ['hello.txt'],
  mermaid: '',
  acceptance_criteria: ['hello.txt が こんにちは になる'],
  verify_commands: ['grep -q こんにちは hello.txt'],
  questions: [],
  risks: [],
  split: [],
});
const awaiting: CardData = { v: 1, state: 'awaiting', round: 1, design };
const approved = approve(awaiting, 'alice', '2026-12-15 00:00 UTC');

const report = {
  summary: '`hello.txt` を日本語にした。',
  changes: ['`hello.txt` を書き換えた'],
  criteria: [{ criterion: 'hello.txt が こんにちは になる', status: 'done', note: 'grep で確かめた' }],
  notes: [],
  blocked: '',
};

type Call = { method: string; path: string; body?: Record<string, unknown> };

function fake(state: { card: CardData | null; pulls?: { number: number; html_url: string; head: { ref: string }; body: string }[] }) {
  const calls: Call[] = [];
  const comments: Comment[] = state.card ? [{ id: 1, body: renderCard(state.card), user: { login: 'glaictory[bot]', type: 'Bot' } }] : [];
  const pulls = state.pulls ?? [];
  let id = 100;
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (method === 'GET' && /\/issues\/\d+$/.test(path)) {
      return json({ number: 3, title: '挨拶を日本語に', body: '日本語にする', state: 'open', user: { login: 'alice' }, labels: [] });
    }
    if (method === 'GET' && path.includes('/comments')) return json(comments);
    if (method === 'POST' && path.endsWith('/comments')) {
      const c = { id: id++, body: body.body, html_url: 'https://github.com/alice/app/issues/3#c', user: { login: 'glaictory[bot]', type: 'Bot' } };
      comments.push(c);
      return json(c, 201);
    }
    if (method === 'PATCH' && path.includes('/issues/comments/')) {
      const c = comments.find((x) => x.id === Number(path.split('/').pop()))!;
      c.body = body.body;
      return json(c);
    }
    if (method === 'GET' && path.includes('/pulls?')) return json(pulls.filter((p) => path.includes(encodeURIComponent(`alice:${p.head.ref}`))));
    if (method === 'POST' && path.endsWith('/pulls')) {
      const p = { number: 7, html_url: 'https://github.com/alice/app/pull/7', head: { ref: body.head }, body: body.body };
      pulls.push(p);
      return json(p, 201);
    }
    if (method === 'PATCH' && /\/pulls\/\d+$/.test(path)) {
      const p = pulls.find((x) => x.number === Number(path.split('/').pop()))!;
      p.body = body.body;
      return json(p);
    }
    if (method === 'POST' && path.endsWith('/labels')) return json([]);
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  return { gh: new GitHub('t', 'alice/app', f), calls, comments, pulls };
}

const env = (over: Partial<Env> = {}): Env => ({
  repo: 'alice/app',
  number: 3,
  token: 't',
  config: DEFAULT_CONFIG,
  actor: 'alice',
  commentBody: '',
  ...over,
});

test('実装の報告の検証', () => {
  const r = validateBuild(JSON.stringify({ ...report, criteria: [{ criterion: 'x', status: 'weird', note: '' }] }));
  assert.equal(r.criteria[0]?.status, 'unsure');
  assert.throws(() => validateBuild({ ...report, changes: 'x' }), /changes/);
  assert.throws(() => validateBuild(''), /JSON/);
});

test('glob とパッチのファイル', () => {
  assert.ok(globToRegExp('.github/**').test('.github/workflows/ci.yml'));
  assert.ok(globToRegExp('**/.env').test('.env'));
  assert.ok(globToRegExp('**/.env.*').test('a/b/.env.local'));
  assert.ok(!globToRegExp('**/.env').test('src/env.ts'));
  assert.ok(globToRegExp('**/*.lock').test('yarn.lock'));
  assert.ok(matchAny('.glaictory/config.yml', BUILD_DENY));
  assert.ok(!matchAny('src/index.ts', BUILD_DENY));
  const p = 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\ndiff --git a/old.md b/new.md\nrename from old.md\n';
  assert.deepEqual(patchFiles(p), ['x.ts', 'old.md', 'new.md']);
  assert.deepEqual(patchStat(p), { added: 2, removed: 1 });
  assert.equal(branchFor(3), 'glaictory/issue-3');
});

test('PR の本文: issue を閉じるリンク、検証の結果、メンションの無害化', () => {
  const body = renderPrBody({
    issue: 3,
    result: validateBuild({ ...report, notes: ['@bob に聞く'] }),
    verify: [
      { command: 'pnpm test', exit: 0, seconds: 3, tail: '' },
      { command: 'pnpm lint', exit: 1, seconds: 2, tail: 'error ```x```' },
    ],
    card: approved,
    runUrl: 'https://github.com/alice/app/actions/runs/1',
    files: 1,
    stat: { added: 1, removed: 1 },
  });
  assert.ok(body.includes('Closes #3'));
  assert.ok(body.includes('**1 本が通らなかった**'));
  assert.ok(body.includes(approved.criteriaHash!));
  assert.ok(body.includes('@​bob'));
  assert.ok(!body.includes('```x```'));
});

test('claude_args: 実装役は編集と Bash を使え、Web は使えない', () => {
  const a = claudeArgs(DEFAULT_CONFIG);
  assert.match(a, /--allowedTools Read,Glob,Grep,Edit,Write,MultiEdit,Bash/);
  assert.match(a, /--disallowedTools WebFetch,WebSearch/);
  assert.match(a, /--json-schema '\{.*\}'$/);
});

test('prepare: 未承認と PR がある issue は止め、承認済みなら設計と検証コマンドを置く', async () => {
  const cwd = process.cwd();
  process.chdir(mkdtempSync(join(tmpdir(), 'glaictory-build-')));
  try {
    assert.match((await prepare(env(), fake({ card: awaiting }).gh)).reason, /承認されていない/);
    const pr = { number: 7, html_url: 'https://github.com/alice/app/pull/7', head: { ref: 'glaictory/issue-3' }, body: '' };
    assert.equal((await prepare(env(), fake({ card: approved, pulls: [pr] }).gh)).proceed, true, "PR があっても作り直す");
    const r = await prepare(env(), fake({ card: approved }).gh);
    assert.equal(r.proceed, true);
    const task = readFileSync('.glaictory-run/task.md', 'utf8');
    assert.ok(task.includes('承認された設計'));
    assert.ok(task.includes('hello.txt が こんにちは になる'));
    assert.deepEqual(JSON.parse(readFileSync('.glaictory-run/verify.json', 'utf8')), ['grep -q こんにちは hello.txt']);
    // カードがなければ issue を設計として使う (build-only)
    assert.equal((await prepare(env(), fake({ card: null }).gh)).proceed, true);
    assert.ok(readFileSync('.glaictory-run/task.md', 'utf8').includes('工場カードはない'));
  } finally {
    process.chdir(cwd);
  }
});

test('approve: 承認済みなら実装だけ始め直す', async () => {
  const f = fake({ card: approved });
  assert.equal(await approveCmd(env(), f.gh), true);
  assert.match(f.comments.at(-1)!.body, /承認済み.*実装を始める/);
  const g = fake({ card: awaiting });
  assert.equal(await approveCmd(env(), g.gh), true);
  assert.match(g.comments.at(-1)!.body, /続けて実装を始める/);
  assert.equal(await approveCmd(env(), fake({ card: null }).gh), false);
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'glaictory-git-'));
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const remote = join(root, 'remote.git');
  sh(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const seed = join(root, 'seed');
  sh(root, 'clone', '-q', remote, seed);
  writeFileSync(join(seed, 'hello.txt'), 'hello\n');
  sh(seed, '-c', 'user.name=t', '-c', 'user.email=t@x', 'add', '.');
  sh(seed, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', 'init');
  sh(seed, 'push', '-q', 'origin', 'HEAD:main');
  // 実装役の作業ツリーで変更を作って、パッチにする
  const work = join(root, 'work');
  sh(root, 'clone', '-q', remote, work);
  const target = join(root, 'target');
  sh(root, 'clone', '-q', remote, target);
  return { root, remote, work, target, sh };
}

function patchOf(work: string, sh: (cwd: string, ...a: string[]) => string, files: Record<string, string>): string {
  for (const [p, c] of Object.entries(files)) {
    const full = join(work, p);
    execFileSync('mkdir', ['-p', join(full, '..')]);
    writeFileSync(full, c);
  }
  sh(work, 'add', '-A');
  const patch = sh(work, 'diff', '--cached', '--binary');
  sh(work, 'reset', '-q', '--hard');
  sh(work, 'clean', '-qfd');
  return patch;
}

const committer = { name: 'glaictory[bot]', email: '1+glaictory[bot]@users.noreply.github.com' };

test('publish: パッチをブランチに積んで push し、PR を出す。やり直しでは同じ PR を書き換える', async () => {
  const s = sandbox();
  const patch = patchOf(s.work, s.sh, { 'hello.txt': 'こんにちは\n' });
  const verify = runVerify(['grep -q hello hello.txt', 'exit 3'], s.target);
  assert.deepEqual(verify.map((v) => v.exit), [0, 3]);
  const f = fake({ card: approved });
  const input = { resultJson: JSON.stringify(report), patch, verify, runUrl: 'https://x/run/1', why: '', cwd: s.target, base: 'main', committer };
  const url = await publish(env(), f.gh, input);
  assert.equal(url, 'https://github.com/alice/app/pull/7');
  assert.equal(s.sh(s.root, '--git-dir', s.remote, 'show', 'glaictory/issue-3:hello.txt'), 'こんにちは\n');
  assert.match(s.sh(s.root, '--git-dir', s.remote, 'log', '-1', '--format=%an %s', 'glaictory/issue-3'), /^glaictory\[bot\] 挨拶を日本語に \(#3\)/);
  const create = f.calls.find((c) => c.method === 'POST' && c.path.endsWith('/pulls'));
  assert.equal(create?.body?.head, 'glaictory/issue-3');
  assert.equal(create?.body?.base, 'main');
  assert.match(f.comments.at(-1)!.body, /PR を出した → https:\/\/github.com\/alice\/app\/pull\/7/);
  assert.match(f.comments.at(-1)!.body, /1 本通らなかった/);
  assert.ok(f.calls.some((c) => c.method === "POST" && c.path.endsWith("/issues/7/labels") && JSON.stringify(c.body).includes("glaictory:review")), "PR をレビューに回す");

  // 2 回目: 同じブランチに force push し、PR は作らずに書き換える
  const again = await publish(env(), f.gh, { ...input, verify: [] });
  assert.equal(again, 'https://github.com/alice/app/pull/7');
  assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/pulls')).length, 1);
  assert.ok(f.calls.some((c) => c.method === 'PATCH' && c.path.endsWith('/pulls/7')));
});

test('publish: 触ってはいけないファイル、空の変更、空の報告は PR にしない', async () => {
  const s = sandbox();
  const bad = patchOf(s.work, s.sh, { '.github/workflows/x.yml': 'on: push\n', 'hello.txt': 'x\n' });
  const f = fake({ card: approved });
  const base = { resultJson: JSON.stringify(report), verify: [], runUrl: '', why: '', cwd: s.target, base: 'main', committer };
  assert.equal(await publish(env(), f.gh, { ...base, patch: bad }), null);
  assert.match(f.comments.at(-1)!.body, /触ってはいけないファイル.*\.github\/workflows\/x\.yml/);
  assert.equal(await publish(env(), f.gh, { ...base, patch: '' }), null);
  assert.match(f.comments.at(-1)!.body, /ファイルを変えなかった/);
  await assert.rejects(publish(env(), f.gh, { ...base, resultJson: '', patch: '', why: 'Credit balance is too low' }), /空/);
  assert.match(f.comments.at(-1)!.body, /Credit balance/);
  assert.ok(!f.calls.some((c) => c.path.endsWith('/pulls') && c.method === 'POST'));
  assert.ok(!existsSync(join(s.target, '.github')));
});
