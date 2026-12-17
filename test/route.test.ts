import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readTargets } from '../bin/glaictory.ts';
import { DEFAULT_CONFIG, loadConfig } from '../src/config.ts';
import { route } from '../src/route.ts';
import { parseYaml } from '../src/yaml.ts';

const repo = { full_name: 'alice/app', owner: { login: 'alice', type: 'User' } };
const alice = { login: 'alice', type: 'User' };
const C = DEFAULT_CONFIG;

test('issue のラベルで入口が決まる', () => {
  const ev = (name: string) => ({ action: 'labeled', sender: alice, label: { name }, issue: { number: 3 }, repository: repo });
  assert.equal(route('issues', ev('glaictory'), C).entry, 'design');
  assert.equal(route('issues', ev('glaictory:build'), C).entry, 'build');
  assert.equal(route('issues', ev('glaictory:build-only'), C).entry, 'build-only');
  assert.equal(route('issues', ev('glaictory:review'), C).entry, 'skip');
  assert.equal(route('issues', ev('bug'), C).entry, 'skip');
  assert.equal(route('issues', ev('glaictory'), C).number, 3);
});

test('PR のラベルでレビューの入口が決まる。フォークは扱わない', () => {
  const ev = (name: string, head = 'alice/app') => ({
    action: 'labeled',
    sender: alice,
    label: { name },
    pull_request: { number: 9, head: { repo: { full_name: head } } },
    repository: repo,
  });
  assert.equal(route('pull_request', ev('glaictory:review'), C).entry, 'review');
  assert.equal(route('pull_request', ev('glaictory:review-only'), C).entry, 'review-only');
  assert.equal(route('pull_request', ev('glaictory:review', 'mallory/app'), C).entry, 'skip');
});

test('工場の App が自分の PR に review を付け直したときだけ、bot でも動く', () => {
  const bot = { login: 'glaictory[bot]', type: 'Bot' };
  const ev = (name: string, ref: string, head = 'alice/app') => ({
    action: 'labeled',
    sender: bot,
    label: { name },
    pull_request: { number: 4, head: { ref, repo: { full_name: head } } },
    repository: repo,
  });
  assert.equal(route('pull_request', ev('glaictory:review', 'glaictory/issue-3'), C).entry, 'review');
  assert.equal(route('pull_request', ev('glaictory:review', 'feature/x'), C).entry, 'skip');
  assert.equal(route('pull_request', ev('glaictory:review-only', 'glaictory/issue-3'), C).entry, 'skip');
  assert.equal(route('pull_request', ev('glaictory:review', 'glaictory/issue-3', 'mallory/app'), C).entry, 'skip');
  assert.equal(route('issues', { action: 'labeled', sender: bot, label: { name: 'glaictory:build' }, issue: { number: 3 }, repository: repo }, C).entry, 'skip');
});

test('許された人だけが動かせる。bot の操作では動かない', () => {
  const ev = (sender: { login: string; type: string }, r = repo) => ({ action: 'labeled', sender, label: { name: 'glaictory' }, issue: { number: 1 }, repository: r });
  assert.equal(route('issues', ev({ login: 'bob', type: 'User' }), C).entry, 'skip');
  assert.equal(route('issues', ev({ login: 'glaictory[bot]', type: 'Bot' }), C).entry, 'skip');
  const org = { full_name: 'acme/app', owner: { login: 'acme', type: 'Organization' } };
  assert.equal(route('issues', ev(alice, org), C).entry, 'skip', 'org は allowed_actors が空なら誰も動かせない');
  const withBob = { ...C, allowedActors: ['bob'] };
  assert.equal(route('issues', ev({ login: 'bob', type: 'User' }, org), withBob).entry, 'design');
});

test('/glaictory コマンド', () => {
  const ev = (body: string) => ({ action: 'created', sender: alice, comment: { body }, issue: { number: 4 }, repository: repo });
  assert.equal(route('issue_comment', ev('/glaictory approve'), C).entry, 'approve');
  assert.equal(route('issue_comment', ev('/glaictory ok'), C).entry, 'approve');
  assert.equal(route('issue_comment', ev('/glaictory status'), C).entry, 'command');
  assert.equal(route('issue_comment', ev('/glaictoryx'), C).entry, 'skip');
  assert.equal(route('issue_comment', ev('LGTM'), C).entry, 'skip');
});

test('CI の完了は工場のブランチの PR だけ判定に回す', () => {
  const ev = (branch: string, head = 'alice/app', prs = [{ number: 7 }]) => ({
    action: 'completed',
    sender: { login: 'glaictory[bot]', type: 'Bot' },
    workflow_run: { conclusion: 'success', head_branch: branch, head_repository: { full_name: head }, pull_requests: prs },
    repository: repo,
  });
  const d = route('workflow_run', ev('glaictory/7-fix'), C);
  assert.deepEqual([d.entry, d.number], ['judge', 7]);
  assert.equal(route('workflow_run', ev('feature/x'), C).entry, 'skip');
  assert.equal(route('workflow_run', ev('glaictory/7-fix', 'mallory/app'), C).entry, 'skip');
  assert.equal(route('workflow_run', ev('glaictory/7-fix', 'alice/app', []), C).entry, 'skip');
});

test('schedule は見回り', () => {
  assert.equal(route('schedule', {}, C).entry, 'daily');
});

test('設定のひな形は初期値と同じに読める', () => {
  const src = readFileSync(new URL('../templates/config.yml', import.meta.url), 'utf8');
  assert.deepEqual(loadConfig(src), DEFAULT_CONFIG);
});

test('設定の上書きと不正な値', () => {
  const c = loadConfig('labels:\n  design: factory\nallowed_actors: [bob, carol]\nauto_merge:\n  mode: on\n  private_repos:\n    max_lines: 50\n');
  assert.equal(c.labels.design, 'glaictory'); // ラベル名は固定。書いても無視する
  assert.equal(c.labels.build, 'glaictory:build');
  assert.deepEqual(c.allowedActors, ['bob', 'carol']);
  assert.equal(c.autoMerge.mode, 'on');
  assert.equal(c.autoMerge.privateRepos.maxLines, 50);
  assert.equal(c.autoMerge.privateRepos.maxFiles, 5);
  assert.throws(() => loadConfig('review:\n  fix_human_prs: force\n'), /suggest \/ push/);
  assert.throws(() => loadConfig('executor: routine\n'), /actions/);
});

test('YAML の読み取り', () => {
  assert.deepEqual(parseYaml('a: 1 # c\nb: "x # y"\nc:\n  - p\n  - "q"\nd: [1, "2"]\ne:\nf: true\n'), {
    a: 1,
    b: 'x # y',
    c: ['p', 'q'],
    d: [1, '2'],
    e: null,
    f: true,
  });
  assert.throws(() => parseYaml('a:\n\t- x'), /タブ/);
  assert.throws(() => parseYaml('a:\n  - k: v'), /リストの中のマップ/);
});

test('targets.yml', () => {
  assert.deepEqual(readTargets('repos:\n  - alice/app\n  - bad name\n  - acme/api.v2\n'), ['alice/app', 'acme/api.v2']);
  assert.throws(() => readTargets('orgs: [acme]\n'), /repos/);
});

test('App の manifest は必要な権限だけで、workflows を含まない', async () => {
  const { manifest } = await import('../src/app.ts');
  const m = manifest('glaictory', 'http://localhost:1234/callback') as {
    default_permissions: Record<string, string>;
    public: boolean;
    hook_attributes: { active: boolean };
  };
  assert.deepEqual(m.default_permissions, { contents: 'write', pull_requests: 'write', issues: 'write', statuses: 'write', metadata: 'read' });
  assert.equal(m.public, false);
  assert.equal(m.hook_attributes.active, false);
});

test('/glaictory revise はやり直しの入口', () => {
  const ev = { action: 'created', sender: alice, comment: { body: '/glaictory revise Q1 は B' }, issue: { number: 4 }, repository: repo };
  assert.equal(route('issue_comment', ev, C).entry, 'revise');
});
