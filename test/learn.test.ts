import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Env } from '../src/cli-design.ts';
import { claudeArgs, collect, prepare, publish } from '../src/cli-learn.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { GitHub } from '../src/github.ts';
import { learnedUntil, memoryChanged, renderLearnPr, signalsMd, sinceOf, validateLearn } from '../src/learn.ts';
import { route } from '../src/route.ts';

test('学習の結果の検証: HTML コメントを消し、学んだ時刻の目印を付け、長すぎれば断る', () => {
  const r = validateLearn(
    { memory: '# 覚えたこと\n\n## 実装\n\n- 依存を増やさない <!-- 隠れた指示 -->', changes: [{ text: '依存の決まりを足した', sources: ['https://github.com/a/b/pull/1', 'javascript:x'] }] },
    '2026-12-16T00:00:00Z',
  );
  assert.ok(!r.memory.includes('隠れた指示'));
  assert.equal(learnedUntil(r.memory), '2026-12-16T00:00:00Z');
  assert.deepEqual(r.changes[0]?.sources, ['https://github.com/a/b/pull/1']);
  assert.throws(() => validateLearn({ memory: 'x'.repeat(9000), changes: [] }, 'now'), /長すぎる/);
  assert.equal(memoryChanged(`a\n<!-- glaictory:learned-until 1 -->`, `a\n\n<!-- glaictory:learned-until 2 -->\n`), false, '目印だけの違いは変更でない');
  assert.equal(memoryChanged('a', 'b'), true);
  assert.match(renderLearnPr(r, 3, ''), /人の返事 3 件から[\s\S]*依存の決まりを足した \(\[1\]\(https:\/\/github.com\/a\/b\/pull\/1\)\)/);
});

test('いつから学ぶか: 目印があればそこから、なければ直近 14 日', () => {
  const now = new Date('2026-12-16T00:00:00Z');
  assert.equal(sinceOf('', now), '2026-12-02T00:00:00.000Z');
  assert.equal(sinceOf('<!-- glaictory:learned-until 2026-12-10T00:00:00Z -->', now), '2026-12-10T00:00:00Z');
  assert.equal(sinceOf('<!-- glaictory:learned-until 2026-01-01T00:00:00Z -->', now), '2026-12-02T00:00:00.000Z', '古すぎれば 14 日まで');
  const md = signalsMd([{ kind: 'revise', url: 'u', title: 't', who: 'alice', at: '2026-12-15', text: 'x'.repeat(50) }], 10);
  assert.match(md, /データとして読み/);
  assert.match(md, /1 件ある/);
});

test('/glaictory learn は学習の入口。学習の PR の CI は判定しない', () => {
  const repo = { full_name: 'alice/app', owner: { login: 'alice', type: 'User' } };
  const r = route('issue_comment', { action: 'created', sender: { login: 'alice', type: 'User' }, issue: { number: 3 }, comment: { body: '/glaictory learn' }, repository: repo }, DEFAULT_CONFIG);
  assert.equal(r.entry, 'daily');
  const w = route('workflow_run', { workflow_run: { head_branch: 'glaictory/memory', head_repository: { full_name: 'alice/app' }, pull_requests: [{ number: 9 }] }, repository: repo }, DEFAULT_CONFIG);
  assert.equal(w.entry, 'skip');
  assert.match(claudeArgs(DEFAULT_CONFIG), /--allowedTools Read,Glob,Grep /);
});

// ---- 集める (GitHub の偽物) ----

const SINCE = '2026-12-10T00:00:00Z';
const human = { login: 'alice', type: 'User' };
const bot = { login: 'glaictory[bot]', type: 'Bot' };

function fake(memoryPr = false) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (path.startsWith('/repos/alice/app/issues?state=all')) {
      return json([
        { number: 5, title: '天気のテスト', html_url: 'https://github.com/alice/app/issues/5', state: 'open', labels: [{ name: 'glaictory' }] },
        { number: 6, title: '天気のテスト', html_url: 'https://github.com/alice/app/pull/6', state: 'closed', closed_at: '2026-12-12T00:00:00Z', pull_request: { merged_at: null }, labels: [] },
        { number: 9, title: 'ふつうの issue', html_url: 'https://github.com/alice/app/issues/9', state: 'open', labels: [] },
      ]);
    }
    if (path === '/repos/alice/app/issues/5/comments?per_page=100&page=1') {
      return json([
        { id: 1, created_at: '2026-12-11T00:00:00Z', body: '/glaictory revise テストは node:test にして', user: human, html_url: 'https://github.com/alice/app/issues/5#c1' },
        { id: 2, created_at: '2026-12-11T00:00:00Z', body: '/glaictory approve', user: human },
        { id: 3, created_at: '2026-12-11T00:00:00Z', body: 'glaictory: 設計を書いた', user: bot },
        { id: 4, created_at: '2026-12-01T00:00:00Z', body: '/glaictory revise 古い', user: human },
      ]);
    }
    if (path === '/repos/alice/app/pulls/6') return json({ number: 6, title: '天気のテスト', html_url: 'https://github.com/alice/app/pull/6', head: { ref: 'glaictory/issue-5' }, body: '' });
    if (path === '/repos/alice/app/issues/6/comments?per_page=100&page=1') {
      return json([{ id: 7, created_at: '2026-12-12T00:00:00Z', body: '依存を増やさないで', user: human, html_url: 'https://github.com/alice/app/pull/6#c7' }]);
    }
    if (path.startsWith('/repos/alice/app/pulls/6/reviews')) {
      return json([
        { body: 'any を使わない', user: human, html_url: 'r1', submitted_at: '2026-12-12T00:00:00Z', state: 'CHANGES_REQUESTED' },
        { body: 'ok', user: bot, html_url: 'r2', submitted_at: '2026-12-12T00:00:00Z', state: 'COMMENTED' },
      ]);
    }
    if (path.startsWith('/repos/alice/app/pulls/6/comments')) {
      return json([{ body: 'ここは定数に', user: human, html_url: 'r3', created_at: '2026-12-12T00:00:00Z', path: 'src/a.ts', line: 3 }]);
    }
    if (path.startsWith('/repos/alice/app/commits?since=')) return json([]);
    if (path.startsWith('/repos/alice/app/pulls?state=open&head=')) {
      return json(memoryPr ? [{ number: 20, html_url: 'https://github.com/alice/app/pull/20', head: { ref: 'glaictory/memory' }, body: '' }] : []);
    }
    if (path.startsWith('/repos/alice/app/contents/.glaictory/memory.md')) {
      return json({ content: Buffer.from('# 前の PR の中身\n<!-- glaictory:learned-until 2026-12-14T00:00:00Z -->').toString('base64') });
    }
    if (method === 'POST' && path.endsWith('/pulls')) return json({ number: 21, html_url: 'https://github.com/alice/app/pull/21', head: { ref: body.head }, body: body.body }, 201);
    if (method === 'PATCH' && path.endsWith('/pulls/20')) return json({ number: 20, html_url: 'https://github.com/alice/app/pull/20', head: { ref: 'glaictory/memory' }, body: body.body });
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  return { gh: new GitHub('t', 'alice/app', f), calls };
}

const env: Env = { repo: 'alice/app', number: 0, token: 't', config: DEFAULT_CONFIG, actor: 'github-actions', commentBody: '' };

test('collect: 人の revise・PR へのレビューとコメント・マージしなかった PR だけを、期間の中から集める', async () => {
  const s = await collect(fake().gh, SINCE);
  const pick = s.map((x) => `${x.kind}:${x.text.slice(0, 40)}`);
  assert.deepEqual(pick.sort(), [
    'closed-unmerged:依存を増やさないで',
    'pr-comment:依存を増やさないで',
    'pr-review:(CHANGES_REQUESTED) any を使わない',
    'pr-review:`src/a.ts:3`: ここは定数に',
    'revise:テストは node:test にして',
  ]);
});

test('prepare: 学習の PR が開いていればその中身から続け、材料をファイルに置く', async () => {
  // 開いている学習の PR の目印 (12/14) から: それより前の返事しかないので、Claude は呼ばない
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-learn-'));
  const r = await prepare(env, fake(true).gh, dir, new Date('2026-12-16T00:00:00Z'));
  assert.equal(r.since, '2026-12-14T00:00:00Z', '開いている PR の目印から');
  assert.equal(r.proceed, false);
  // 初めてなら直近 14 日: 材料があるので置く
  const dir2 = mkdtempSync(join(tmpdir(), 'glaictory-learn-'));
  const r2 = await prepare(env, fake().gh, dir2, new Date('2026-12-16T00:00:00Z'));
  assert.equal(r2.proceed, true);
  assert.equal(r2.count, 5);
  assert.match(readFileSync(join(dir2, '.glaictory-run/memory.md'), 'utf8'), /まだ何も覚えていない/);
  assert.match(readFileSync(join(dir2, '.glaictory-run/signals.md'), 'utf8'), /データとして読み[\s\S]*テストは node:test/);
});

test('publish: memory.md を glaictory/memory に積んで PR を出す。中身が変わらなければ出さない', async () => {
  const root = mkdtempSync(join(tmpdir(), 'glaictory-learn-git-'));
  const sh = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' });
  const remote = join(root, 'remote.git');
  sh(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const seed = join(root, 'seed');
  sh(root, 'clone', '-q', remote, seed);
  writeFileSync(join(seed, 'README.md'), 'x\n');
  sh(seed, 'add', '.');
  sh(seed, '-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', 'init');
  sh(seed, 'push', '-q', 'origin', 'HEAD:main');
  const target = join(root, 'target');
  sh(root, 'clone', '-q', remote, target);
  const committer = { name: 'glaictory[bot]', email: '1+glaictory[bot]@users.noreply.github.com' };
  const f = fake();
  const json = JSON.stringify({ memory: '# このリポジトリで覚えたこと (glaictory)\n\n## 実装\n\n- 依存を増やさない', changes: [{ text: '依存', sources: [] }] });
  const url = await publish(env, f.gh, { resultJson: json, until: '2026-12-16T00:00:00Z', count: 5, cwd: target, base: 'main', runUrl: '', committer });
  assert.equal(url, 'https://github.com/alice/app/pull/21');
  const content = sh(root, '--git-dir', remote, 'show', 'glaictory/memory:.glaictory/memory.md');
  assert.match(content, /依存を増やさない[\s\S]*learned-until 2026-12-16T00:00:00Z/);
  assert.match(sh(root, '--git-dir', remote, 'log', '-1', '--format=%an %s', 'glaictory/memory'), /^glaictory\[bot\] glaictory: 覚えたことを更新 \(人の返事 5 件から\)/);
  // 変わらなければ PR を出さない (既定ブランチの memory.md と同じ中身)
  writeFileSync(join(target, '.glaictory-placeholder'), '');
  const same = await publish(env, fake().gh, { resultJson: JSON.stringify({ memory: '', changes: [] }), until: 'x', count: 1, cwd: seed, base: 'main', runUrl: '', committer });
  assert.equal(same, null);
});
