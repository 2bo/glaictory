import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hiddenRun } from '../src/cli-review.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { hiddenFindings, hiddenNote, judgeHidden, pickReviewModel, validateHiddenTests } from '../src/hidden.ts';
import { REVIEW_SCHEMA } from '../src/review.ts';

const none = () => false;

test('隠しテスト: 置いてよいパスだけ通す', () => {
  const t = (path: string, content = 'x') => ({ path, criterion: 'c', content });
  const r = validateHiddenTests([t('test/a.glaictory-hidden.test.ts'), t('../evil.test.ts'), t('/abs/x.test.ts'), t('.github/workflows/x.test.yml'), t('src/main.ts')], none);
  assert.deepEqual(r.tests.map((x) => x.path), ['test/a.glaictory-hidden.test.ts']);
  assert.match(r.rejected.join('\n'), /リポジトリの外.*\n.*リポジトリの外.*\n.*置いてはいけない.*\n.*テストのファイルに見えない/);
  const r2 = validateHiddenTests([t('test/exists.test.ts'), t('test/b.test.ts'), t('test/b.test.ts'), t('test/empty.test.ts', '  ')], (p) => p === 'test/exists.test.ts');
  assert.deepEqual(r2.tests.map((x) => x.path), ['test/b.test.ts']);
  assert.match(r2.rejected.join('\n'), /既にある.*\n.*2 回.*\n.*中身が空/);
  // 6 個目からは見ない
  assert.equal(validateHiddenTests(Array.from({ length: 7 }, (_, i) => t(`test/n${i}.test.ts`)), none).tests.length, 5);
  assert.deepEqual(validateHiddenTests('nope', none), { tests: [], rejected: [] });
  assert.ok(validateHiddenTests([t('src/__tests__/x.ts'), t('spec/x_spec.rb')], none).tests.length === 2);
});

test('隠しテスト: 外すと通るときだけ「落ちた」にする', () => {
  const tests = [{ path: 'test/x.test.ts', criterion: 'c', content: 'x' }];
  const ok = [{ command: 't', exit: 0, seconds: 1, tail: '' }];
  const ng = [{ command: 't', exit: 1, seconds: 1, tail: 'boom' }];
  assert.equal(judgeHidden(tests, [], ok, null).status, 'passed');
  assert.equal(judgeHidden(tests, [], ng, ok).status, 'failed');
  assert.equal(judgeHidden(tests, [], ng, ng).status, 'broken');
  assert.equal(judgeHidden([], ['x: 理由'], [], null).status, 'skipped');
  assert.equal(hiddenFindings(judgeHidden(tests, [], ng, ng)).length, 0, '壊れているだけなら指摘にしない');
  const f = hiddenFindings(judgeHidden(tests, [], ng, ok));
  assert.equal(f.length, 1);
  assert.equal(f[0]?.severity, 'must');
  assert.match(hiddenNote(judgeHidden(tests, [], ok, null)), /1 個.*すべて通った/);
  assert.match(hiddenNote(judgeHidden(tests, [], ng, ng)), /判定に使わなかった/);
  assert.equal(hiddenNote(null), '');
});

test('隠しテスト: 置いて実行し、片づける (外すと通るなら failed)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-hidden-'));
  writeFileSync(join(dir, 'ok.txt'), 'yes');
  const run = (cmds: string[], tests: unknown[]) => {
    const rd = join(dir, '.glaictory-run');
    mkdirSync(rd, { recursive: true });
    writeFileSync(join(rd, 'verify.json'), JSON.stringify(cmds));
    return hiddenRun(JSON.stringify({ summary: '', findings: [], hidden_tests: tests }), dir);
  };
  // 隠しテストのファイルに FAIL と書いてあれば落ちる検証コマンド
  const cmd = 'for f in $(find . -name "*.glaictory-hidden.test.sh"); do grep -q FAIL "$f" && exit 1; done; exit 0';
  const pass = run([cmd], [{ path: 'test/a.glaictory-hidden.test.sh', criterion: 'c', content: 'PASS' }]);
  assert.equal(pass.status, 'passed');
  assert.ok(!existsSync(join(dir, 'test/a.glaictory-hidden.test.sh')), '置いたテストは消す');
  assert.equal(run([cmd], [{ path: 'test/b.glaictory-hidden.test.sh', criterion: 'c', content: 'FAIL' }]).status, 'failed');
  assert.equal(run(['exit 1'], [{ path: 'test/c.glaictory-hidden.test.sh', criterion: 'c', content: 'PASS' }]).status, 'broken');
  assert.equal(run([cmd], []).status, 'skipped');
  assert.equal(readFileSync(join(dir, 'ok.txt'), 'utf8'), 'yes');
});

test('レビュー役のモデル: 小さく安全な工場の PR だけ軽いモデル', () => {
  const C = DEFAULT_CONFIG;
  const diff = (path: string, n: number) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,${n} @@\n${'+x\n'.repeat(n)}`;
  assert.deepEqual(pickReviewModel({ config: C, mode: 'factory', size: 'S', diff: diff('src/a.ts', 10) }).model, 'sonnet');
  assert.equal(pickReviewModel({ config: C, mode: 'factory', size: 'M', diff: diff('src/a.ts', 10) }).model, 'opus');
  assert.equal(pickReviewModel({ config: C, mode: 'human', size: 'S', diff: diff('src/a.ts', 10) }).model, 'opus');
  assert.equal(pickReviewModel({ config: C, mode: 'factory', size: 'S', diff: diff('src/a.ts', 500) }).model, 'opus');
  const deny = pickReviewModel({ config: C, mode: 'factory', size: 'S', diff: diff('.github/workflows/ci.yml', 3) });
  assert.equal(deny.model, 'opus');
  assert.match(deny.reason, /触ってはいけない/);
  const same = { ...C, models: { ...C.models, reviewLow: 'opus' } };
  assert.equal(pickReviewModel({ config: same, mode: 'factory', size: 'S', diff: diff('src/a.ts', 1) }).risk, 'high');
});

test('レビューの出力の形に hidden_tests がある', () => {
  assert.ok((REVIEW_SCHEMA.required as readonly string[]).includes('hidden_tests'));
});
