import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeArgs, prepare, publish } from '../src/cli-kaizen.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { GitHub } from '../src/github.ts';
import { aggregate, due, kaizenUntil, renderReport, validateKaizen, withKaizenUntil } from '../src/kaizen.ts';
import { inputOf, type Metrics, parseExecution, summarize } from '../src/metrics.ts';
import { route } from '../src/route.ts';

const EXEC = [
  { type: 'system', subtype: 'init' },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'pnpm: command not found' }] } },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pnpm test' } }] } },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'pnpm test' } }] } },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't4', name: 'Read', input: { file_path: 'src/a.ts' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't4', content: 'const secret = 1' }] } },
  { type: 'result', subtype: 'success', num_turns: 7, duration_ms: 90000, total_cost_usd: 0.123456, is_error: false, permission_denials: [{ tool_name: 'WebFetch', tool_input: { url: 'https://x' } }] },
];

const meta = { job: 'build', number: 5, runId: '1', at: '2026-12-16T00:00:00Z' };

test('記録: 道具の回数・失敗・拒否・繰り返しだけを取り、中身は持ち出さない', () => {
  const m = summarize(parseExecution(JSON.stringify(EXEC)), meta);
  assert.equal(m.turns, 7);
  assert.equal(m.costUsd, 0.1235);
  assert.deepEqual(m.tools, { Bash: 3, Read: 1 });
  assert.deepEqual(m.errors, [{ tool: 'Bash', input: 'pnpm test', error: 'pnpm: command not found' }]);
  assert.deepEqual(m.denials, [{ tool: 'WebFetch', input: 'https://x' }]);
  assert.deepEqual(m.repeats, [{ command: 'pnpm test', count: 3 }]);
  assert.ok(!JSON.stringify(m).includes('secret'), 'ファイルの中身は持ち出さない');
  // JSON Lines でも読める。記録がなければ not-run
  assert.equal(summarize(parseExecution(EXEC.map((x) => JSON.stringify(x)).join('\n')), meta).turns, 7);
  assert.equal(summarize([], meta).subtype, 'not-run');
  assert.equal(inputOf('Write', { file_path: 'a.ts', content: '中身' }), 'a.ts');
});

const metrics = (over: Partial<Metrics> = {}): Metrics => ({ ...summarize(parseExecution(JSON.stringify(EXEC)), meta), ...over });

test('集計: 課金の分数はジョブごとに切り上げ。Claude は役ごと', () => {
  const a = aggregate(
    [
      { runId: '1', event: 'issues', job: 'route', seconds: 8, conclusion: 'success' },
      { runId: '1', event: 'issues', job: 'build', seconds: 130, conclusion: 'success' },
      { runId: '2', event: 'issues', job: 'route', seconds: 9, conclusion: 'success' },
      { runId: '2', event: 'issues', job: 'design', seconds: 40, conclusion: 'failure' },
    ],
    [metrics(), metrics({ ran: false })],
    '2026-12-09T00:00:00Z',
    '2026-12-16T00:00:00Z',
  );
  assert.equal(a.runs, 2);
  assert.equal(a.billableMinutes, 1 + 3 + 1 + 1);
  assert.deepEqual(a.failedJobs, [{ job: 'design', runId: '2' }]);
  assert.deepEqual(a.byJob[0], { job: 'build', count: 1, minutes: 2.2, billable: 3 });
  assert.deepEqual(a.claude, [{ job: 'build', runs: 1, turns: 7, minutes: 1.5, costUsd: 0.12, errors: 1, denials: 1 }]);
  const r = validateKaizen({
    summary: '小さなジョブが多い',
    findings: [
      { kind: 'waste', title: 'route が毎回 1 分', evidence: '2 回で 2 分', proposal: 'まとめる', target: 'glaictory' },
      { kind: 'odd', title: 'pnpm がない', evidence: '1 回失敗', proposal: '`corepack enable`', target: 'repo' },
      { kind: 'waste', title: '', evidence: '', proposal: '', target: 'repo' },
    ],
  });
  assert.equal(r.findings.length, 2);
  assert.equal(r.findings[1]?.kind, 'stumble');
  const body = renderReport(a, r, '');
  assert.match(body, /課金の分数 \*\*6 分\*\*/);
  assert.match(body, /glaictory 本体の改善案[\s\S]*route が毎回 1 分[\s\S]*このリポジトリの改善案[\s\S]*pnpm がない/);
  assert.match(body, /\| build \| 1 \| 7 \(7\) \| 1.5 分 \| \$0.12 \| 1 \| 1 \|/);
});

test('いつ出すか: 前回から 7 日、または /glaictory kaizen', () => {
  const now = new Date('2026-12-16T00:00:00Z');
  assert.equal(due(null, now, 7, false), true);
  assert.equal(due('2026-12-12T00:00:00Z', now, 7, false), false);
  assert.equal(due('2026-12-12T00:00:00Z', now, 7, true), true);
  assert.equal(due('2026-12-09T00:30:00Z', now, 7, false), true, '1 時間までの早まりは許す');
  assert.equal(kaizenUntil(withKaizenUntil(withKaizenUntil('本文', 'a'), 'b')), 'b');
  const repo = { full_name: 'alice/app', owner: { login: 'alice', type: 'User' } };
  assert.equal(route('issue_comment', { action: 'created', sender: { login: 'alice', type: 'User' }, issue: { number: 1 }, comment: { body: '/glaictory kaizen' }, repository: repo }, DEFAULT_CONFIG).entry, 'kaizen');
  assert.match(claudeArgs(DEFAULT_CONFIG), /--allowedTools Read,Glob,Grep /);
});

function fake(issueBody: string | null) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const f = (async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('https://api.github.com', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (path.startsWith('/repos/alice/app/issues?state=open&labels=')) {
      return json(issueBody === null ? [] : [{ number: 30, title: 'glaictory 改善レポート', body: issueBody, state: 'open', user: { login: 'b' }, labels: [] }]);
    }
    if (path.startsWith('/repos/alice/app/actions/runs?created=')) {
      return json({ workflow_runs: [{ id: 1, name: 'glaictory', event: 'issues', created_at: 'x' }, { id: 2, name: 'CI', event: 'push', created_at: 'x' }] });
    }
    if (path.startsWith('/repos/alice/app/actions/runs/1/jobs')) {
      return json({ jobs: [{ name: 'glaictory / build', conclusion: 'success', started_at: '2026-12-15T00:00:00Z', completed_at: '2026-12-15T00:02:10Z' }, { name: 'glaictory / ack', conclusion: 'skipped', started_at: null, completed_at: null }] });
    }
    if (path.startsWith('/repos/alice/app/actions/runs/1/artifacts')) {
      return json({ artifacts: [{ id: 9, name: 'glaictory-metrics-build', expired: false }, { id: 10, name: 'glaictory-build', expired: false }] });
    }
    if (path === '/repos/alice/app/actions/artifacts/9/zip') return new Response('zip', { status: 200 });
    if (method === 'POST' && path === '/repos/alice/app/issues') return json({ number: 31, title: body.title, body: body.body, state: 'open', user: { login: 'b' }, labels: [] }, 201);
    if (method === 'POST' && path.endsWith('/comments')) return json({ id: 1, body: body.body, html_url: 'https://github.com/alice/app/issues/31#c1', user: { login: 'b', type: 'Bot' } }, 201);
    if (method === 'PATCH') return json({});
    return json({ message: 'not found' }, 404);
  }) as typeof fetch;
  return { gh: new GitHub('t', 'alice/app', f), calls };
}

test('prepare と publish: 工場の実行だけを集め、レポートの issue がなければ作ってコメントし、目印を進める', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-kaizen-'));
  const now = new Date('2026-12-16T00:00:00Z');
  // 前回から 7 日たっていなければ集めない
  const early = await prepare(fake('<!-- glaictory:kaizen-until 2026-12-14T00:00:00Z -->').gh, { cwd: dir, force: false, now });
  assert.equal(early.proceed, false);
  const f = fake(null);
  const r = await prepare(f.gh, { cwd: dir, force: false, now, unzip: () => [metrics()] });
  assert.equal(r.proceed, true);
  const data = JSON.parse(readFileSync(join(dir, '.glaictory-run/kaizen.json'), 'utf8'));
  assert.equal(data.aggregate.runs, 1, 'CI の実行は数えない');
  assert.equal(data.aggregate.billableMinutes, 3);
  assert.equal(data.metrics.length, 1, 'glaictory-metrics- の成果物だけ');
  assert.ok(!f.calls.some((c) => c.path.includes('/runs/2/')));

  const g = fake(null);
  const url = await publish(g.gh, { resultJson: JSON.stringify({ summary: 's', findings: [] }), aggregate: data.aggregate, runUrl: '' });
  assert.equal(url, 'https://github.com/alice/app/issues/31#c1');
  const made = g.calls.find((c) => c.method === 'POST' && c.path === '/repos/alice/app/issues');
  assert.deepEqual(made?.body?.labels, ['glaictory:kaizen']);
  const patched = g.calls.find((c) => c.method === 'PATCH' && c.path === '/repos/alice/app/issues/31');
  assert.equal(kaizenUntil(String(patched?.body?.body)), '2026-12-16T00:00:00.000Z');
});
