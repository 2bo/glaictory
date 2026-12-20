import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ciWorkflows, matchName, parseTargets, removals, renderCaller, resolveTargets } from '../src/targets.ts';

const yml = `owners:
  alice:
    repos: ["*"]
    exclude: [notes, "old-*"]
  acme:
    repos: [web-*, api]
repos:
  - bob/tool
`;

test('targets.yml: 持ち主ごとのパターンと、1 つずつの書き方', () => {
  const spec = parseTargets(yml);
  assert.deepEqual(spec.owners, [
    { owner: 'alice', include: ['*'], exclude: ['notes', 'old-*'] },
    { owner: 'acme', include: ['web-*', 'api'], exclude: [] },
  ]);
  assert.deepEqual(spec.repos, ['bob/tool']);
  // repos を省いたら全部
  assert.deepEqual(parseTargets('owners:\n  alice:\n').owners, [{ owner: 'alice', include: ['*'], exclude: [] }]);
  // 従来の書き方もそのまま読める
  assert.deepEqual(parseTargets('repos:\n  - alice/app\n').repos, ['alice/app']);
});

test('targets.yml: 書き間違いは止める', () => {
  assert.throws(() => parseTargets('repos:\n  - bad name\n'), /owner\/name/);
  assert.throws(() => parseTargets('orgs: [acme]\n'), /owners: も repos: も/);
  assert.throws(() => parseTargets('owners: [alice]\n'), /マップ/);
});

test('名前のパターンは * だけ、大文字小文字を区別しない', () => {
  assert.ok(matchName('web-*', 'Web-Front'));
  assert.ok(matchName('*', 'x'));
  assert.ok(!matchName('web-*', 'api-web'));
  assert.ok(!matchName('a.b', 'axb')); // . は文字どおり
});

test('対象: アーカイブとフォークは除き、除外を引き、1 つずつのものを足す', () => {
  const m = (name: string, o: { isArchived?: boolean; isFork?: boolean } = {}) => ({ name, isArchived: !!o.isArchived, isFork: !!o.isFork });
  const got = resolveTargets(parseTargets(yml), {
    alice: [m('app'), m('notes'), m('old-site'), m('archived', { isArchived: true }), m('forked', { isFork: true })],
    acme: [m('web-a'), m('api'), m('infra')],
  });
  assert.deepEqual(got, ['acme/api', 'acme/web-a', 'alice/app', 'bob/tool']);
});

test('外れたリポジトリ: 前に入れたもの・呼び出しが残っているもののうち、いまの対象にないもの', () => {
  assert.deepEqual(removals(['alice/app'], ['alice/app', 'alice/gone'], ['alice/notes', 'Alice/App']), ['alice/gone', 'alice/notes']);
  assert.deepEqual(removals(['alice/app'], [], []), []);
});

test('呼び出しワークフローの CI の名前を、そのリポジトリのワークフローから入れる', () => {
  const tpl = readFileSync(new URL('../templates/caller.yml', import.meta.url), 'utf8');
  assert.deepEqual(ciWorkflows(['CI', 'Deploy', 'Node.js CI', 'tests', 'glaictory', 'Lint and build', 'CodeQL']), ['CI', 'Node.js CI', 'tests', 'Lint and build']);
  const out = renderCaller(tpl, ['Test', 'Deploy']);
  assert.match(out, /workflows: \["Test"\] #/);
  assert.doesNotMatch(out, /\[CI\]/);
  // CI らしいものがなければそのまま
  assert.equal(renderCaller(tpl, ['Deploy']), tpl);
});
