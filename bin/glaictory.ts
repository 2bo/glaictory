#!/usr/bin/env node
// glaictory の手元用コマンド。gh と git だけを使う (npm 依存なし、Node 22.18 以上)。
//
//   node bin/glaictory.ts app     [--name glaictory]           GitHub App を登録 (1 回だけ)
//   node bin/glaictory.ts secrets [--repo owner/name ...]      App の ID と鍵を secret に入れる
//   node bin/glaictory.ts install [--repo owner/name ...] [--dry-run]
//   node bin/glaictory.ts doctor  [--repo owner/name ...]
//
// --repo がなければ ~/.config/glaictory/targets.yml の repos を読む。
// 対象のリポジトリ名は手元にだけ置く (この公開リポジトリには書かない)。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readApp, registerApp, SECRET_APP_KEY, SECRET_CLIENT_ID, setAppSecrets } from '../src/app.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { parseYaml } from '../src/yaml.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = join(homedir(), '.config', 'glaictory', 'targets.yml');
const INSTALL_BRANCH = 'glaictory-install'; // glaictory/ で始めない (工場の PR と区別する)
const SECRETS = ['CLAUDE_CODE_OAUTH_TOKEN', SECRET_CLIENT_ID, SECRET_APP_KEY];

const LABELS: { name: string; color: string; description: string }[] = [
  { name: DEFAULT_CONFIG.labels.design, color: '3b4fd8', description: 'glaictory: 設計から始める' },
  { name: DEFAULT_CONFIG.labels.build, color: '4fc1c6', description: 'glaictory: 設計済み。実装・レビュー・判定まで' },
  { name: DEFAULT_CONFIG.labels.buildOnly, color: '4fc1c6', description: 'glaictory: 実装して PR を出すだけ' },
  { name: DEFAULT_CONFIG.labels.review, color: 'f7e463', description: 'glaictory: PR をレビューして直す' },
  { name: DEFAULT_CONFIG.labels.reviewOnly, color: 'f7e463', description: 'glaictory: PR にレビューコメントだけ' },
  { name: 'glaictory:needs-you', color: 'e8452c', description: 'glaictory: 人の判断待ち' },
];

type Repo = { nameWithOwner: string; defaultBranch: string; visibility: string; ownerType: string };

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}): string {
  return execFileSync(cmd, args, { cwd: opts.cwd, input: opts.input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function parseArgs(argv: string[]): { cmd: string; repos: string[]; dryRun: boolean; name: string } {
  const [cmd = 'help', ...rest] = argv;
  const repos: string[] = [];
  let dryRun = false;
  let name = 'glaictory';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--repo') repos.push(rest[++i] ?? '');
    else if (a === '--name') name = rest[++i] ?? name;
    else throw new Error(`知らない引数: ${a}`);
  }
  return { cmd, repos, dryRun, name };
}

export function readTargets(src: string): string[] {
  const root = parseYaml(src);
  const repos = root && typeof root === 'object' && !Array.isArray(root) ? root.repos : null;
  if (!Array.isArray(repos)) throw new Error('targets.yml に repos: のリストがありません');
  return repos.map(String).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r));
}

function targets(fromArgs: string[]): string[] {
  if (fromArgs.length > 0) return fromArgs;
  if (!existsSync(TARGETS)) {
    throw new Error(`対象がありません。--repo owner/name を付けるか、${TARGETS} に\nrepos:\n  - owner/name\nを書いてください`);
  }
  return readTargets(readFileSync(TARGETS, 'utf8'));
}

function repoInfo(name: string): Repo {
  const j = JSON.parse(run('gh', ['repo', 'view', name, '--json', 'nameWithOwner,defaultBranchRef,visibility,owner']));
  const ownerType = run('gh', ['api', `users/${j.owner.login}`, '-q', '.type']);
  return { nameWithOwner: j.nameWithOwner, defaultBranch: j.defaultBranchRef.name, visibility: j.visibility, ownerType };
}

function missingSecrets(name: string): string[] {
  const have = new Set(run('gh', ['secret', 'list', '-R', name, '--json', 'name', '-q', '.[].name']).split('\n'));
  return SECRETS.filter((s) => !have.has(s));
}

function warnings(repo: Repo): string[] {
  const w: string[] = [];
  const missing = missingSecrets(repo.nameWithOwner);
  if (missing.length > 0) w.push(`secret が足りない: ${missing.join(', ')} (App の 2 つは glaictory secrets、トークンは gh secret set で)`);
  if (repo.ownerType === 'Organization') w.push('org のリポジトリ: .glaictory/config.yml の allowed_actors を必ず書く');
  if (repo.visibility !== 'PUBLIC') w.push('非公開: Actions は月 2,000 分の枠から引かれ、ブランチ保護は使えない (GitHub Free)');
  return w;
}

function install(name: string, dryRun: boolean): void {
  const repo = repoInfo(name);
  console.log(`\n== ${repo.nameWithOwner} (${repo.visibility.toLowerCase()}, 既定 ${repo.defaultBranch})`);

  for (const l of LABELS) {
    if (dryRun) console.log(`  [dry-run] ラベル ${l.name}`);
    else run('gh', ['label', 'create', l.name, '--color', l.color, '--description', l.description, '--force', '-R', repo.nameWithOwner]);
  }
  if (!dryRun) console.log(`  ラベル ${LABELS.length} 個を作成・更新`);

  const dir = mkdtempSync(join(tmpdir(), 'glaictory-'));
  try {
    run('gh', ['repo', 'clone', repo.nameWithOwner, dir, '--', '--depth', '1', '--branch', repo.defaultBranch]);
    run('git', ['switch', '-c', INSTALL_BRANCH], { cwd: dir });

    const caller = join(dir, '.github', 'workflows', 'glaictory.yml');
    mkdirSync(dirname(caller), { recursive: true });
    writeFileSync(caller, readFileSync(join(ROOT, 'templates', 'caller.yml'), 'utf8'));

    const config = join(dir, '.glaictory', 'config.yml');
    if (!existsSync(config)) {
      mkdirSync(dirname(config), { recursive: true });
      writeFileSync(config, readFileSync(join(ROOT, 'templates', 'config.yml'), 'utf8'));
    }

    run('git', ['add', '.github/workflows/glaictory.yml', '.glaictory/config.yml'], { cwd: dir });
    const changed = run('git', ['diff', '--cached', '--name-only'], { cwd: dir });
    if (changed === '') {
      console.log('  ファイルは最新。PR は出さない');
    } else if (dryRun) {
      console.log(`  [dry-run] PR で入れるファイル:\n${changed.replace(/^/gm, '    ')}`);
    } else {
      run('git', ['commit', '-m', 'glaictory を入れる'], { cwd: dir });
      run('git', ['push', '--force', '-u', 'origin', INSTALL_BRANCH], { cwd: dir });
      const body = [
        'glaictory の呼び出しワークフローと設定を入れます。',
        '',
        '- `.github/workflows/glaictory.yml`: 共通ワークフロー `2bo/glaictory` を呼ぶ',
        '- `.glaictory/config.yml`: 設定 (既にあれば触らない)',
        '',
        '`workflow_run.workflows` をこのリポジトリの CI の名前に合わせてからマージしてください。',
      ].join('\n');
      const existing = run('gh', ['pr', 'list', '-R', repo.nameWithOwner, '--head', INSTALL_BRANCH, '--json', 'url', '-q', '.[0].url']);
      const url = existing || run('gh', ['pr', 'create', '-R', repo.nameWithOwner, '--head', INSTALL_BRANCH, '--base', repo.defaultBranch, '--title', 'glaictory を入れる', '--body', body]);
      console.log(`  PR: ${url}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const w of warnings(repo)) console.log(`  ! ${w}`);
}

function doctor(name: string): void {
  const repo = repoInfo(name);
  const w = warnings(repo);
  console.log(`${repo.nameWithOwner}: ${w.length === 0 ? 'OK' : ''}`);
  for (const x of w) console.log(`  ! ${x}`);
}

async function main(): Promise<void> {
  const { cmd, repos, dryRun, name } = parseArgs(process.argv.slice(2));
  if (cmd === 'app') {
    const app = await registerApp(name);
    console.log(`App を登録しました: ${app.name} (ID ${app.id})`);
    console.log(`鍵の置き場: ~/.config/glaictory/app.pem (他のユーザーは読めない)`);
    console.log(`次に、使うリポジトリへ App を入れてください: https://github.com/apps/${app.slug}/installations/new`);
  } else if (cmd === 'secrets') {
    const app = readApp();
    for (const r of targets(repos)) {
      setAppSecrets(r);
      console.log(`${r}: ${SECRET_CLIENT_ID} と ${SECRET_APP_KEY} を入れた (App ${app.slug})`);
    }
  } else if (cmd === 'install') for (const r of targets(repos)) install(r, dryRun);
  else if (cmd === 'doctor') for (const r of targets(repos)) doctor(r);
  else console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 10).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
