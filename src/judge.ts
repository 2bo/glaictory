// 自動マージの判定 (副作用なし)。条件を 1 つずつ確かめ、全部そろったときだけ「マージしてよい」にする。
// 分からないこと (CI が読めない、大きさが分からない) は、マージしない側に倒す。
import { matchAny } from './build.ts';
import type { Config } from './config.ts';

export type Check = { ok: boolean; text: string };
export type Verdict = { ok: boolean; checks: Check[] };

export type JudgeInput = {
  factoryPr: boolean; // glaictory/ のブランチの PR
  entry: 'build' | 'build-only' | null; // PR の本文の目印から。なければ null
  size: 'S' | 'M' | 'L' | null; // 工場カードの大きさ
  additions: number;
  deletions: number;
  files: string[];
  isPrivate: boolean;
  draft: boolean;
  mergeable: boolean | null; // GitHub が計算中なら null
  labels: string[];
  reviewState: string | null; // glaictory/review のチェック (success など)。なければ null
  verify: { total: number; failed: number } | null;
  // CI: 名前ごとの結果。読めなかったら null
  ci: { name: string; state: 'success' | 'failure' | 'pending' }[] | null;
  // 直近 7 日に revert された工場の PR の番号。数えられなかったら null
  reverts: number[] | null;
};

export const HOLD_LABEL = 'glaictory:hold';

export function judge(i: JudgeInput, c: Config): Verdict {
  const am = c.autoMerge;
  const limit = i.isPrivate ? am.privateRepos : { maxLines: am.maxLines, maxFiles: am.maxFiles };
  const lines = i.additions + i.deletions;
  const denied = i.files.filter((f) => matchAny(f, c.denyPaths));
  const checks: Check[] = [];
  const add = (ok: boolean, text: string) => checks.push({ ok, text });

  add(i.factoryPr, i.factoryPr ? '工場の PR' : '工場の PR ではない (人の PR は自動マージしない)');
  add(i.entry === 'build', i.entry === 'build' ? '設計から承認された実装' : i.entry === 'build-only' ? '実装だけの依頼 (自動マージしない)' : '工場の PR の目印がない');
  add(
    i.size !== null && am.sizes.includes(i.size),
    i.size === null ? '大きさが分からない (工場カードがない)' : `大きさ ${i.size} (自動マージは ${am.sizes.join(' / ')} だけ)`,
  );
  add(lines <= limit.maxLines, `変更 ${lines} 行 (上限 ${limit.maxLines}${i.isPrivate ? '、private' : ''})`);
  add(i.files.length <= limit.maxFiles, `${i.files.length} ファイル (上限 ${limit.maxFiles})`);
  add(denied.length === 0, denied.length === 0 ? '触ってはいけない所 (deny_paths) に触れていない' : `deny_paths に触れている: ${denied.slice(0, 5).join(', ')}`);
  add(i.reviewState === 'success', i.reviewState === 'success' ? '工場のレビュー ✓' : `工場のレビューが ✓ でない (${i.reviewState ?? 'なし'})`);
  add(
    i.verify !== null && i.verify.failed === 0,
    i.verify === null ? '検証コマンドの結果が分からない' : i.verify.failed === 0 ? `検証コマンド ${i.verify.total} 本すべて通った` : `検証コマンドが ${i.verify.failed} 本通らなかった`,
  );
  add(...ciCheck(i.ci, c.checks));
  add(!i.draft, i.draft ? '下書きの PR' : '下書きではない');
  add(i.mergeable === true, i.mergeable === true ? '競合なし' : i.mergeable === false ? '競合がある' : 'マージできるか GitHub が計算中');
  add(
    i.reverts !== null && i.reverts.length < am.maxReverts7d,
    i.reverts === null
      ? '直近の revert を数えられなかった'
      : i.reverts.length < am.maxReverts7d
        ? `直近 7 日の工場の PR の revert ${i.reverts.length} 件 (止めるのは ${am.maxReverts7d} 件から)`
        : `ブレーカー: 直近 7 日で工場の PR が ${i.reverts.length} 件 revert された (${i.reverts.map((n) => `#${n}`).join(', ')})。自動マージを止めている`,
  );
  add(!i.labels.includes(HOLD_LABEL), i.labels.includes(HOLD_LABEL) ? `\`${HOLD_LABEL}\` が付いている` : `\`${HOLD_LABEL}\` は付いていない`);
  return { ok: checks.every((x) => x.ok), checks };
}

// config.checks が空なら「ある CI は全部 ✓」、書いてあれば「その名前が全部 ✓」
function ciCheck(ci: JudgeInput['ci'], required: string[]): [boolean, string] {
  if (ci === null) return [false, 'CI の結果を読めなかった (App に Checks の読み取り権限が要る)'];
  if (required.length > 0) {
    const missing = required.filter((n) => !ci.some((x) => x.name === n && x.state === 'success'));
    return missing.length === 0 ? [true, `必須の CI ✓ (${required.join(', ')})`] : [false, `必須の CI が ✓ でない: ${missing.join(', ')}`];
  }
  const bad = ci.filter((x) => x.state !== 'success');
  if (ci.length === 0) return [true, 'CI はない'];
  return bad.length === 0 ? [true, `CI ${ci.length} 本すべて ✓`] : [false, `CI が ✓ でない: ${bad.map((x) => `${x.name} (${x.state})`).join(', ')}`];
}

export const JUDGE_MARKER = '<!-- glaictory:judge -->';

export function renderJudge(v: Verdict, mode: 'observe' | 'on', merged: boolean): string {
  const head = v.ok
    ? mode === 'on'
      ? merged
        ? '### ✅ glaictory: 自動マージした'
        : '### ✅ glaictory: 自動マージしてよいと判定したが、マージに失敗した'
      : '### 🟢 glaictory: 自動マージしてよいと判定 (観察モードなのでマージはしない)'
    : '### ⏸ glaictory: 自動マージしない';
  const L = [JUDGE_MARKER, head, '', ...v.checks.map((x) => `- ${x.ok ? '✅' : '❌'} ${x.text}`), ''];
  if (!v.ok) L.push('<sub>マージするかは人が決める。</sub>');
  else if (mode === 'observe') L.push('<sub>判定が当たっているかを数週間見てから、`auto_merge.mode: on` にする。</sub>');
  return L.join('\n');
}
