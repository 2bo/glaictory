// 学習の工程を Actions から動かす。
//   prepare … (読み取りのトークン) 前回から増えた人の返事を集める。なければ Claude を呼ばない
//   publish … (App のトークン) 書き直した memory.md を glaictory/memory のブランチに積み、PR を出す (作るか書き換える)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Env, env, setOutput } from './cli-design.ts';
import type { Config } from './config.ts';
import { GitHub } from './github.ts';
import {
  LEARN_SCHEMA,
  MEMORY_BRANCH,
  MEMORY_PATH,
  memoryChanged,
  renderLearnPr,
  type Signal,
  signalsMd,
  sinceOf,
  validateLearn,
} from './learn.ts';
import { BRANCH_PREFIX, COMMAND } from './route.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_DIR = '.glaictory-run';

type Item = {
  number: number;
  title: string;
  html_url: string;
  state: string;
  pull_request?: { merged_at?: string | null };
  labels: { name: string }[];
  closed_at?: string | null;
};
type Who = { login: string; type: string };

const human = (u: Who | null | undefined) => !!u && u.type !== 'Bot' && !u.login.endsWith('[bot]');

// 前回から増えた人の返事を集める
export async function collect(gh: GitHub, since: string): Promise<Signal[]> {
  const out: Signal[] = [];
  const items: Item[] = [];
  for (let page = 1; page <= 3; page++) {
    const got = await gh.req<Item[]>('GET', `/repos/${gh.repo}/issues?state=all&since=${encodeURIComponent(since)}&per_page=100&page=${page}`);
    items.push(...got);
    if (got.length < 100) break;
  }
  for (const it of items) {
    if (it.pull_request) {
      const pr = await gh.pull(it.number);
      if (!pr.head.ref.startsWith(BRANCH_PREFIX) || pr.head.ref === MEMORY_BRANCH) continue;
      const title = pr.title ?? it.title;
      const comments = (await gh.comments(it.number)).filter((c) => human(c.user) && (c as { created_at?: string }).created_at! >= since);
      for (const c of comments) {
        if (c.body.trim().startsWith(COMMAND)) continue;
        out.push({ kind: 'pr-comment', url: c.html_url ?? it.html_url, title, who: c.user.login, at: (c as { created_at?: string }).created_at ?? '', text: c.body });
      }
      const reviews = await gh.req<{ body: string | null; user: Who; html_url: string; submitted_at?: string; state: string }[]>(
        'GET',
        `/repos/${gh.repo}/pulls/${it.number}/reviews?per_page=100`,
      );
      for (const r of reviews) {
        if (!human(r.user) || (r.submitted_at ?? '') < since || !(r.body ?? '').trim()) continue;
        out.push({ kind: 'pr-review', url: r.html_url, title, who: r.user.login, at: r.submitted_at ?? '', text: `(${r.state}) ${r.body}` });
      }
      const inline = await gh.req<{ body: string; user: Who; html_url: string; created_at: string; path: string; line?: number | null }[]>(
        'GET',
        `/repos/${gh.repo}/pulls/${it.number}/comments?per_page=100&since=${encodeURIComponent(since)}`,
      );
      for (const c of inline) {
        if (!human(c.user) || c.created_at < since) continue;
        out.push({ kind: 'pr-review', url: c.html_url, title, who: c.user.login, at: c.created_at, text: `\`${c.path}${c.line ? `:${c.line}` : ''}\`: ${c.body}` });
      }
      if (it.state === 'closed' && !it.pull_request.merged_at && (it.closed_at ?? '') >= since) {
        const why = comments.at(-1)?.body ?? '(理由のコメントなし)';
        out.push({ kind: 'closed-unmerged', url: it.html_url, title, who: '?', at: it.closed_at ?? '', text: why });
      }
      continue;
    }
    if (!it.labels.some((l) => l.name.startsWith('glaictory'))) continue;
    for (const c of await gh.comments(it.number)) {
      const at = (c as { created_at?: string }).created_at ?? '';
      if (!human(c.user) || at < since) continue;
      const body = c.body.trim();
      if (body.startsWith(`${COMMAND} revise`)) {
        out.push({ kind: 'revise', url: c.html_url ?? it.html_url, title: it.title, who: c.user.login, at, text: body.slice(`${COMMAND} revise`.length).trim() });
      } else if (!body.startsWith(COMMAND)) {
        out.push({ kind: 'pr-comment', url: c.html_url ?? it.html_url, title: it.title, who: c.user.login, at, text: body });
      }
    }
  }
  const days = Math.max(1, Math.ceil((Date.now() - Date.parse(since)) / 86400_000));
  for (const n of await gh.revertedFactoryPrs(days).catch(() => [] as number[])) {
    const pr = await gh.pull(n);
    out.push({ kind: 'reverted', url: pr.html_url, title: pr.title ?? `#${n}`, who: '?', at: since, text: 'マージしたあと revert された。何が悪かったかを推し量る' });
  }
  return out;
}

// いま覚えていること: 学習の PR が開いていればそのブランチ、なければ既定ブランチ
export async function currentMemory(gh: GitHub, cwd: string): Promise<string> {
  const open = await gh.openPull(MEMORY_BRANCH);
  if (open) {
    try {
      const f = await gh.req<{ content: string }>('GET', `/repos/${gh.repo}/contents/${MEMORY_PATH}?ref=${encodeURIComponent(MEMORY_BRANCH)}`);
      return Buffer.from(f.content, 'base64').toString('utf8');
    } catch {
      // 読めなければ既定ブランチ
    }
  }
  const p = join(cwd, MEMORY_PATH);
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

export async function prepare(e: Env, gh: GitHub, cwd: string, now = new Date()): Promise<{ proceed: boolean; count: number; until: string; since: string }> {
  const memory = await currentMemory(gh, cwd);
  const since = sinceOf(memory, now);
  const until = now.toISOString();
  const signals = await collect(gh, since);
  if (signals.length === 0) return { proceed: false, count: 0, until, since };
  mkdirSync(join(cwd, RUN_DIR), { recursive: true });
  writeFileSync(join(cwd, RUN_DIR, 'signals.md'), signalsMd(signals));
  writeFileSync(join(cwd, RUN_DIR, 'memory.md'), memory || '(まだ何も覚えていない)\n');
  return { proceed: true, count: signals.length, until, since };
}

export function claudeArgs(config: Config): string {
  const schema = JSON.stringify(LEARN_SCHEMA);
  if (schema.includes("'")) throw new Error('スキーマに単引用符がある');
  return [
    `--model ${config.models.design}`,
    '--max-turns 20',
    '--allowedTools Read,Glob,Grep',
    '--disallowedTools Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch',
    `--json-schema '${schema}'`,
  ].join(' ');
}

function git(cwd: string, args: string[], extra: Record<string, string> = {}): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...extra } });
  if (r.status !== 0) throw new Error(`git ${args[0]} に失敗: ${(r.stderr || r.stdout).slice(0, 500)}`);
  return r.stdout;
}

export async function publish(
  e: Env,
  gh: GitHub,
  p: { resultJson: string; until: string; count: number; cwd: string; base: string; runUrl: string; committer: { name: string; email: string } },
): Promise<string | null> {
  if (p.resultJson.trim() === '') throw new Error('学習役が結果を返さなかった');
  const before = await currentMemory(gh, p.cwd);
  const r = validateLearn(p.resultJson, p.until);
  if (!memoryChanged(before, r.memory)) {
    console.log('覚えることは変わらなかった');
    return null;
  }
  const who = { GIT_AUTHOR_NAME: p.committer.name, GIT_AUTHOR_EMAIL: p.committer.email, GIT_COMMITTER_NAME: p.committer.name, GIT_COMMITTER_EMAIL: p.committer.email };
  git(p.cwd, ['checkout', '-q', '-B', MEMORY_BRANCH, `origin/${p.base}`]);
  mkdirSync(dirname(join(p.cwd, MEMORY_PATH)), { recursive: true });
  writeFileSync(join(p.cwd, MEMORY_PATH), r.memory);
  git(p.cwd, ['add', MEMORY_PATH]);
  git(p.cwd, ['commit', '--no-verify', '-q', '-m', `glaictory: 覚えたことを更新 (人の返事 ${p.count} 件から)`], who);
  // 学習のブランチは工場だけが書くので、毎回既定ブランチの最新から作り直して上書きする
  git(p.cwd, ['push', '--force', '-q', 'origin', `HEAD:refs/heads/${MEMORY_BRANCH}`]);
  const body = renderLearnPr(r, p.count, p.runUrl);
  const title = 'glaictory: 覚えたことを更新';
  const open = await gh.openPull(MEMORY_BRANCH);
  const pr = open ? await gh.updatePull(open.number, { title, body }) : await gh.createPull({ title, head: MEMORY_BRANCH, base: p.base, body });
  return pr.html_url;
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const e = env();
  const gh = new GitHub(e.token, e.repo);
  if (cmd === 'prepare') {
    const r = await prepare(e, gh, process.cwd());
    setOutput(e.output, 'proceed', String(r.proceed));
    setOutput(e.output, 'count', String(r.count));
    setOutput(e.output, 'until', r.until);
    if (r.proceed) {
      setOutput(e.output, 'prompt', readFileSync(join(ROOT, 'prompts', 'learn.md'), 'utf8'));
      setOutput(e.output, 'claude_args', claudeArgs(e.config));
    }
    console.log(r.proceed ? `人の返事 ${r.count} 件から学ぶ (${r.since} 以降)` : `${r.since} 以降、学ぶ材料はない`);
  } else if (cmd === 'publish') {
    const url = await publish(e, gh, {
      resultJson: process.env.LEARN_JSON ?? '',
      until: process.env.UNTIL ?? new Date().toISOString(),
      count: Number(process.env.COUNT ?? '0'),
      cwd: process.env.TARGET_DIR ?? 'target',
      base: process.env.BASE_BRANCH ?? 'main',
      runUrl: process.env.RUN_URL ?? '',
      committer: {
        name: process.env.COMMITTER_NAME || 'glaictory[bot]',
        email: process.env.COMMITTER_EMAIL || 'glaictory[bot]@users.noreply.github.com',
      },
    });
    console.log(url ? `学習の PR: ${url}` : 'PR は出さない');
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
