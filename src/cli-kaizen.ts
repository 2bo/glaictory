// 改善レポートを Actions から動かす (App のトークン。Actions の読み取りが要る)。
//   prepare … 前回から every 日たっていれば、その間の実行の時間と Claude の実行記録を集めて材料を作る
//   publish … 改善役の出力を検証し、「glaictory 改善レポート」の issue にコメントで足す
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Env, env, setOutput } from './cli-design.ts';
import type { Config } from './config.ts';
import { type Issue, GitHub } from './github.ts';
import {
  type Aggregate,
  aggregate,
  due,
  type JobTime,
  KAIZEN_LABEL,
  KAIZEN_SCHEMA,
  KAIZEN_TITLE,
  kaizenUntil,
  renderReport,
  validateKaizen,
  withKaizenUntil,
} from './kaizen.ts';
import type { Metrics } from './metrics.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_DIR = '.glaictory-run';
export const EVERY_DAYS = 7;

export async function reportIssue(gh: GitHub): Promise<Issue | null> {
  const got = await gh.req<Issue[]>('GET', `/repos/${gh.repo}/issues?state=open&labels=${encodeURIComponent(KAIZEN_LABEL)}&per_page=10`);
  return got.find((i) => !i.pull_request) ?? null;
}

type Run = { id: number; name: string; event: string; created_at: string };
type Job = { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null };
type Artifact = { id: number; name: string; expired: boolean };

// 期間の中の工場の実行: ジョブの時間と、Claude の実行記録 (成果物 glaictory-metrics-*)
export async function collect(gh: GitHub, since: string, unzip: (zip: ArrayBuffer) => Metrics[]): Promise<{ jobs: JobTime[]; metrics: Metrics[] }> {
  const runs: Run[] = [];
  for (let page = 1; page <= 5; page++) {
    const got = await gh.req<{ workflow_runs: Run[] }>('GET', `/repos/${gh.repo}/actions/runs?created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${page}`);
    runs.push(...got.workflow_runs.filter((r) => r.name === 'glaictory'));
    if (got.workflow_runs.length < 100) break;
  }
  const jobs: JobTime[] = [];
  const metrics: Metrics[] = [];
  for (const r of runs) {
    const js = await gh.req<{ jobs: Job[] }>('GET', `/repos/${gh.repo}/actions/runs/${r.id}/jobs?per_page=100`);
    for (const j of js.jobs) {
      if (!j.started_at || !j.completed_at || j.conclusion === 'skipped') continue;
      const seconds = Math.max(0, (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000);
      jobs.push({ runId: String(r.id), event: r.event, job: j.name.split(' / ').pop() ?? j.name, seconds, conclusion: j.conclusion ?? '' });
    }
    const arts = await gh.req<{ artifacts: Artifact[] }>('GET', `/repos/${gh.repo}/actions/runs/${r.id}/artifacts?per_page=100`);
    for (const a of arts.artifacts) {
      if (a.expired || !a.name.startsWith('glaictory-metrics-')) continue;
      const res = await gh.f(`${gh.api}/repos/${gh.repo}/actions/artifacts/${a.id}/zip`, {
        headers: { authorization: `Bearer ${gh.token}`, accept: 'application/vnd.github+json' },
      });
      if (res.ok) metrics.push(...unzip(await res.arrayBuffer()));
    }
  }
  return { jobs, metrics };
}

// zip は unzip コマンドで開く (ランナーにある)
export function unzipMetrics(zip: ArrayBuffer): Metrics[] {
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-metrics-'));
  writeFileSync(join(dir, 'a.zip'), Buffer.from(zip));
  const r = spawnSync('unzip', ['-o', '-q', 'a.zip', '-d', 'out'], { cwd: dir });
  if (r.status !== 0) return [];
  return readdirSync(join(dir, 'out'))
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      try {
        const m = JSON.parse(readFileSync(join(dir, 'out', f), 'utf8')) as Metrics;
        return m.v === 1 ? [m] : [];
      } catch {
        return [];
      }
    });
}

export async function prepare(
  gh: GitHub,
  o: { cwd: string; force: boolean; now?: Date; unzip?: (zip: ArrayBuffer) => Metrics[] },
): Promise<{ proceed: boolean; reason: string; since: string; until: string }> {
  const now = o.now ?? new Date();
  const issue = await reportIssue(gh);
  const last = issue ? kaizenUntil(issue.body ?? '') : null;
  const until = now.toISOString();
  const since = last ?? new Date(now.getTime() - EVERY_DAYS * 86400_000).toISOString();
  if (!due(last, now, EVERY_DAYS, o.force)) return { proceed: false, reason: `前回のレポートから ${EVERY_DAYS} 日たっていない`, since, until };
  const { jobs, metrics } = await collect(gh, since, o.unzip ?? unzipMetrics);
  if (jobs.length === 0) return { proceed: false, reason: 'この期間に工場の実行がない', since, until };
  const agg = aggregate(jobs, metrics, since, until);
  mkdirSync(join(o.cwd, RUN_DIR), { recursive: true });
  writeFileSync(join(o.cwd, RUN_DIR, 'kaizen.json'), JSON.stringify({ aggregate: agg, metrics }, null, 1));
  return { proceed: true, reason: '', since, until };
}

export function claudeArgs(config: Config): string {
  const schema = JSON.stringify(KAIZEN_SCHEMA);
  if (schema.includes("'")) throw new Error('スキーマに単引用符がある');
  return [
    `--model ${config.models.design}`,
    '--max-turns 20',
    '--allowedTools Read,Glob,Grep',
    '--disallowedTools Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch',
    `--json-schema '${schema}'`,
  ].join(' ');
}

export async function publish(gh: GitHub, p: { resultJson: string; aggregate: Aggregate; runUrl: string }): Promise<string> {
  const r = validateKaizen(p.resultJson);
  const body = renderReport(p.aggregate, r, p.runUrl);
  let issue = await reportIssue(gh);
  if (!issue) {
    issue = await gh.req<Issue>('POST', `/repos/${gh.repo}/issues`, {
      title: KAIZEN_TITLE,
      body: 'glaictory が週に 1 回、工場の実行の記録から無駄・つまずき・失敗と改善案をまとめてコメントする。`/glaictory kaizen` でいつでも出せる。',
      labels: [KAIZEN_LABEL],
    });
  }
  const c = await gh.comment(issue.number, body);
  await gh.req('PATCH', `/repos/${gh.repo}/issues/${issue.number}`, { body: withKaizenUntil(issue.body ?? '', p.aggregate.until) });
  return c.html_url ?? `#${issue.number}`;
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const e: Env = env();
  const gh = new GitHub(e.token, e.repo);
  if (cmd === 'prepare') {
    const r = await prepare(gh, { cwd: process.cwd(), force: process.env.FORCE === 'true' });
    setOutput(e.output, 'proceed', String(r.proceed));
    if (r.proceed) {
      setOutput(e.output, 'prompt', readFileSync(join(ROOT, 'prompts', 'kaizen.md'), 'utf8'));
      setOutput(e.output, 'claude_args', claudeArgs(e.config));
    }
    console.log(r.proceed ? `改善レポートを作る (${r.since} 〜 ${r.until})` : `作らない: ${r.reason}`);
  } else if (cmd === 'publish') {
    const file = process.env.KAIZEN_FILE ?? '';
    if (!file || !existsSync(file)) throw new Error('集計のファイルがない');
    const { aggregate: agg } = JSON.parse(readFileSync(file, 'utf8')) as { aggregate: Aggregate };
    const url = await publish(gh, { resultJson: process.env.KAIZEN_JSON ?? '', aggregate: agg, runUrl: process.env.RUN_URL ?? '' });
    console.log(`改善レポート: ${url}`);
  } else {
    throw new Error(`知らないサブコマンド: ${cmd}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
