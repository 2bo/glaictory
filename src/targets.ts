// 手元の targets.yml (どのリポジトリに工場を入れるか) を読み、実際のリポジトリ名の一覧にする。副作用なし。
//
//   owners:                      # 持ち主ごとに、名前のパターンで選ぶ
//     2bo:
//       repos: ["*"]             # * は任意の文字列。大文字小文字は区別しない
//       exclude: [Obsidian-Zettelkasten]
//   repos:                       # 1 つずつ書いてもよい (従来の書き方)
//     - someone/app
//
// アーカイブ済みとフォークは、パターンでは選ばない (repos: に書けば入る)。
import { parseYaml, type YamlValue } from './yaml.ts';

export type OwnerRule = { owner: string; include: string[]; exclude: string[] };
export type TargetSpec = { owners: OwnerRule[]; repos: string[] };
export type RepoMeta = { name: string; isArchived: boolean; isFork: boolean };

const FULL = /^[\w.-]+\/[\w.-]+$/;
const OWNER = /^[\w.-]+$/;

function strings(v: YamlValue | undefined): string[] {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  return list.map((x) => String(x).trim()).filter((x) => x !== '');
}

function isMap(v: YamlValue | undefined): v is { [key: string]: YamlValue } {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseTargets(src: string): TargetSpec {
  const root = parseYaml(src);
  if (!isMap(root)) throw new Error('targets.yml が読めません (owners: か repos: を書く)');
  const owners: OwnerRule[] = [];
  if (root.owners !== undefined && root.owners !== null) {
    if (!isMap(root.owners)) throw new Error('targets.yml の owners: は「持ち主: { repos, exclude }」のマップで書く');
    for (const [owner, rule] of Object.entries(root.owners)) {
      if (!OWNER.test(owner)) throw new Error(`targets.yml の持ち主の名前が正しくありません: ${owner}`);
      const r = isMap(rule) ? rule : {};
      const include = strings(r.repos);
      owners.push({ owner, include: include.length > 0 ? include : ['*'], exclude: strings(r.exclude) });
    }
  }
  const repos = strings(root.repos as YamlValue | undefined);
  const bad = repos.filter((r) => !FULL.test(r));
  if (bad.length > 0) throw new Error(`targets.yml の repos: は owner/name で書く: ${bad.join(', ')}`);
  if (owners.length === 0 && repos.length === 0) throw new Error('targets.yml に owners: も repos: もありません');
  return { owners, repos };
}

// * だけを使える名前のパターン
export function matchName(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(name);
}

// listing: 持ち主ごとのリポジトリ一覧 (gh repo list の結果)
export function resolveTargets(spec: TargetSpec, listing: Record<string, RepoMeta[]>): string[] {
  const out = new Set<string>();
  for (const rule of spec.owners) {
    for (const r of listing[rule.owner] ?? []) {
      if (r.isArchived || r.isFork) continue;
      if (!rule.include.some((p) => matchName(p, r.name))) continue;
      if (rule.exclude.some((p) => matchName(p, r.name))) continue;
      out.add(`${rule.owner}/${r.name}`);
    }
  }
  for (const r of spec.repos) out.add(r);
  return [...out].sort((a, b) => a.localeCompare(b));
}

// 取り除く PR を出すリポジトリ: 前に入れた (か、いま呼び出しワークフローがある) のに、対象から外れたもの
export function removals(current: string[], previous: string[], withCaller: string[]): string[] {
  const keep = new Set(current.map((r) => r.toLowerCase()));
  const out = new Set<string>();
  for (const r of [...previous, ...withCaller]) if (!keep.has(r.toLowerCase())) out.add(r);
  return [...out].sort((a, b) => a.localeCompare(b));
}

// 呼び出しワークフローの workflow_run.workflows を、そのリポジトリの CI の名前にする。
// 工場の判定役は CI の完了で起きるので、名前が合っていないと判定が走らない。
// CI らしい名前 (CI / test / check / lint / build を含む) だけを選ぶ。デプロイなどで判定役を起こさないため。
// 見つからなければテンプレートの [CI] のままにする (install が注意を出す)。
export function ciWorkflows(workflowNames: string[]): string[] {
  return workflowNames.filter((n) => n !== 'glaictory' && /(^|[^a-z])(ci|tests?|checks?|lint|build)([^a-z]|$)/i.test(n));
}

export function renderCaller(template: string, workflowNames: string[]): string {
  const ci = ciWorkflows(workflowNames);
  if (ci.length === 0) return template;
  const list = `[${ci.map((n) => JSON.stringify(n)).join(', ')}]`;
  return template.replace(/^(\s*workflows:\s*)\[CI\]( #.*)?$/m, `$1${list} # glaictory install がこのリポジトリのワークフローから入れた`);
}
