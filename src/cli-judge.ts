// 自動マージの判定を Actions から動かす (App のトークン)。
//   judge … 工場の PR の条件をそろえて判定し、PR に判定を書く。auto_merge.mode が on で、全部そろったときだけマージする
import { prMeta } from './build.ts';
import { type Env, env, findCard } from './cli-design.ts';
import { NEEDS_YOU } from './design.ts';
import { type Comment, GitHub, type Pull } from './github.ts';
import { judge, type JudgeInput, JUDGE_MARKER, renderJudge, type Verdict } from './judge.ts';
import { BRANCH_PREFIX } from './route.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function issueOf(pr: Pull): number | null {
  const m = /^glaictory\/issue-(\d+)$/.exec(pr.head.ref);
  return m ? Number(m[1]) : null;
}

export async function gather(gh: GitHub, n: number, wait = 3000): Promise<{ pr: Pull; input: JudgeInput }> {
  // mergeable は GitHub が裏で計算するので、null なら少し待って取り直す
  let pr = await gh.pull(n);
  for (let i = 0; i < 3 && (pr.mergeable === null || pr.mergeable === undefined); i++) {
    await sleep(wait);
    pr = await gh.pull(n);
  }
  const sha = pr.head.sha ?? '';
  const issue = issueOf(pr);
  const card = issue === null ? null : (findCard(await gh.comments(issue))?.data ?? null);
  const meta = prMeta(pr.body);
  const review = (await gh.statuses(sha)).find((s) => s.context === 'glaictory/review')?.state ?? null;
  return {
    pr,
    input: {
      factoryPr: pr.head.ref.startsWith(BRANCH_PREFIX) && pr.head.repo?.full_name === gh.repo,
      entry: meta?.entry ?? null,
      size: card?.state === 'approved' ? card.design.size : null,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      files: await gh.pullFiles(n),
      isPrivate: await gh.isPrivate(),
      draft: pr.draft ?? false,
      mergeable: pr.mergeable ?? null,
      labels: (pr.labels ?? []).map((l) => l.name),
      reviewState: review,
      verify: meta ? { total: meta.verifyTotal, failed: meta.verifyFailed } : null,
      ci: await gh.ci(sha),
      reverts: await gh.revertedFactoryPrs().catch(() => null),
    },
  };
}

async function upsertJudge(gh: GitHub, n: number, body: string): Promise<void> {
  const old = (await gh.comments(n)).find((c: Comment) => c.user.type === 'Bot' && c.body.includes(JUDGE_MARKER));
  if (old) await gh.editComment(old.id, body);
  else await gh.comment(n, body);
}

export async function run(e: Env, gh: GitHub, wait = 3000): Promise<{ verdict: Verdict; merged: boolean } | null> {
  const mode = e.config.autoMerge.mode;
  if (mode === 'off') {
    console.log('auto_merge.mode が off なので判定しない');
    return null;
  }
  const { pr, input } = await gather(gh, e.number, wait);
  if (pr.state && pr.state !== 'open') return null;
  const verdict = judge(input, e.config);
  let merged = false;
  if (verdict.ok && mode === 'on') {
    try {
      const r = await gh.mergePull(e.number, pr.head.sha ?? '', `${pr.title ?? ''} (#${e.number})`);
      merged = r.merged;
      if (merged) await gh.deleteBranch(pr.head.ref);
    } catch (err) {
      console.warn(`マージできなかった: ${err instanceof Error ? err.message : err}`);
    }
  }
  await upsertJudge(gh, e.number, renderJudge(verdict, mode, merged));
  const issue = issueOf(pr);
  if (merged && issue !== null) {
    await gh.removeLabel(issue, NEEDS_YOU);
  }
  console.log(`判定: ${verdict.ok ? 'マージしてよい' : 'マージしない'} (${mode})${merged ? ' → マージした' : ''}`);
  return { verdict, merged };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const e = env();
  run(e, new GitHub(e.token, e.repo)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
