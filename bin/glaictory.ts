#!/usr/bin/env node
// glaictory の手元用コマンド。gh と git だけを使う (npm 依存なし、Node 22.18 以上)。
//
//   node bin/glaictory.ts app     [--name glaictory]           GitHub App を登録 (1 回だけ)
//   node bin/glaictory.ts targets                              targets.yml から決まる対象を表示
//   node bin/glaictory.ts install [--repo owner/name ...] [--dry-run]
//   node bin/glaictory.ts token   [--repo owner/name ...]      Claude の OAuth トークンを入れ替える
//   node bin/glaictory.ts secrets [--repo owner/name ...]      App の ID と鍵を secret に入れ直す
//   node bin/glaictory.ts doctor  [--repo owner/name ...]
//
// --repo がなければ ~/.config/glaictory/targets.yml を読む。
// 対象のリポジトリ名は手元にだけ置く (この公開リポジトリには書かない)。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_JSON, appInstalledOn, readApp, registerApp, SECRET_APP_KEY, SECRET_CLIENT_ID, setAppSecrets } from '../src/app.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { ciWorkflows, parseTargets, type RepoMeta, removals, renderCaller, resolveTargets, type TargetSpec } from '../src/targets.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_DIR = join(homedir(), '.config', 'glaictory');
const TARGETS = join(CONFIG_DIR, 'targets.yml');
// install が入れたリポジトリの一覧。ダッシュボードの mod もこれを読む
const INSTALLED = join(CONFIG_DIR, 'repos.json');
const INSTALL_BRANCH = 'glaictory-install'; // glaictory/ で始めない (工場の PR と区別する)
const UNINSTALL_BRANCH = 'glaictory-uninstall';
const CALLER_PATH = '.github/workflows/glaictory.yml';
const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
const SECRETS = [TOKEN, SECRET_CLIENT_ID, SECRET_APP_KEY];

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

function ok(cmd: string, args: string[]): boolean {
  try {
    run(cmd, args);
    return true;
  } catch {
    return false;
  }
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

// ---- 対象 ----

function listOwner(owner: string): RepoMeta[] {
  const out = run('gh', ['repo', 'list', owner, '--limit', '1000', '--json', 'name,isArchived,isFork']);
  return JSON.parse(out) as RepoMeta[];
}

type Targets = { repos: string[]; spec: TargetSpec | null; listing: Record<string, RepoMeta[]> };

function targets(fromArgs: string[]): Targets {
  if (fromArgs.length > 0) return { repos: fromArgs, spec: null, listing: {} };
  if (!existsSync(TARGETS)) {
    throw new Error(`対象がありません。--repo owner/name を付けるか、${TARGETS} に書いてください (README の「対象の選び方」)`);
  }
  const spec = parseTargets(readFileSync(TARGETS, 'utf8'));
  const listing: Record<string, RepoMeta[]> = {};
  for (const o of spec.owners) listing[o.owner] = listOwner(o.owner);
  return { repos: resolveTargets(spec, listing), spec, listing };
}

function readInstalled(): string[] {
  try {
    const j = JSON.parse(readFileSync(INSTALLED, 'utf8')) as { repos?: unknown };
    return Array.isArray(j.repos) ? j.repos.map(String) : [];
  } catch {
    return [];
  }
}

function writeInstalled(repos: string[]): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(INSTALLED, `${JSON.stringify({ repos, at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
}

// ---- リポジトリの様子 ----

function repoInfo(name: string): Repo {
  const j = JSON.parse(run('gh', ['repo', 'view', name, '--json', 'nameWithOwner,defaultBranchRef,visibility,owner']));
  const ownerType = run('gh', ['api', `users/${j.owner.login}`, '-q', '.type']);
  return { nameWithOwner: j.nameWithOwner, defaultBranch: j.defaultBranchRef.name, visibility: j.visibility, ownerType };
}

let viewerLogin = '';
function viewer(): string {
  if (viewerLogin === '') viewerLogin = run('gh', ['api', 'user', '-q', '.login']);
  return viewerLogin;
}

// 自分以外に書き込める人。書き込める人はワークフローを足して secret (Pro のトークン) を抜き出せる
function othersWithPush(repo: string): string[] {
  const out = run('gh', ['api', '--paginate', `repos/${repo}/collaborators?per_page=100`, '-q', '.[] | select(.permissions.push) | .login']);
  return out.split('\n').filter((l) => l !== '' && l.toLowerCase() !== viewer().toLowerCase());
}

function secretNames(repo: string): Set<string> {
  return new Set(run('gh', ['secret', 'list', '-R', repo, '--json', 'name', '-q', '.[].name']).split('\n'));
}

function workflowNames(repo: string): string[] {
  try {
    return run('gh', ['api', '--paginate', `repos/${repo}/actions/workflows?per_page=100`, '-q', '.workflows[].name']).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function hasCaller(repo: string): boolean {
  return ok('gh', ['api', `repos/${repo}/contents/${CALLER_PATH}`, '--silent']);
}

// ---- トークン (画面に出さずに 1 回だけ聞く) ----

async function askHidden(prompt: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('トークンを聞けません (端末から実行してください)');
  stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return await new Promise<string>((resolve, reject) => {
    let s = '';
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') {
          done();
          resolve(s.trim());
          return;
        }
        if (c === '\u0003') {
          done();
          reject(new Error('止めました'));
          return;
        }
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1);
        else s += c;
      }
    };
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
    };
    stdin.on('data', onData);
  });
}

let tokenValue = '';
async function claudeToken(): Promise<string> {
  if (tokenValue === '') {
    tokenValue = await askHidden('Claude の OAuth トークン (claude setup-token の値。画面には出ません): ');
    if (tokenValue === '') throw new Error('トークンが空です');
  }
  return tokenValue;
}

function setToken(repo: string, token: string): void {
  execFileSync('gh', ['secret', 'set', TOKEN, '-R', repo], { input: token, stdio: ['pipe', 'ignore', 'inherit'] });
}

// ---- install / uninstall ----

async function install(name: string, dryRun: boolean): Promise<boolean> {
  const repo = repoInfo(name);
  console.log(`\n== ${repo.nameWithOwner} (${repo.visibility.toLowerCase()}, 既定 ${repo.defaultBranch})`);

  const others = othersWithPush(repo.nameWithOwner);
  if (others.length > 0) {
    console.log(`  ✗ 入れない: 自分以外に書き込める人がいる (${others.join(', ')})。Pro のトークンを抜き出せてしまう`);
    return false;
  }

  for (const l of LABELS) {
    if (dryRun) continue;
    run('gh', ['label', 'create', l.name, '--color', l.color, '--description', l.description, '--force', '-R', repo.nameWithOwner]);
  }
  console.log(`  ${dryRun ? '[dry-run] ' : ''}ラベル ${LABELS.length} 個を作成・更新`);

  const workflows = workflowNames(repo.nameWithOwner);
  const ci = ciWorkflows(workflows);
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-'));
  try {
    run('gh', ['repo', 'clone', repo.nameWithOwner, dir, '--', '--depth', '1', '--branch', repo.defaultBranch]);
    run('git', ['switch', '-c', INSTALL_BRANCH], { cwd: dir });

    const caller = join(dir, CALLER_PATH);
    mkdirSync(dirname(caller), { recursive: true });
    // 既にあれば、手で直した CI の名前を残す
    const template = readFileSync(join(ROOT, 'templates', 'caller.yml'), 'utf8');
    const kept = existsSync(caller) ? /^\s*workflows:\s*(\[.*\])/m.exec(readFileSync(caller, 'utf8'))?.[1] : undefined;
    const body = kept && kept !== '[CI]' ? template.replace(/^(\s*workflows:\s*)\[CI\].*$/m, `$1${kept}`) : renderCaller(template, workflows);
    writeFileSync(caller, body);

    const config = join(dir, '.glaictory', 'config.yml');
    if (!existsSync(config)) {
      mkdirSync(dirname(config), { recursive: true });
      writeFileSync(config, readFileSync(join(ROOT, 'templates', 'config.yml'), 'utf8'));
    }

    run('git', ['add', CALLER_PATH, '.glaictory/config.yml'], { cwd: dir });
    const changed = run('git', ['diff', '--cached', '--name-only'], { cwd: dir });
    if (changed === '') {
      console.log('  ファイルは最新。PR は出さない');
    } else if (dryRun) {
      console.log(`  [dry-run] PR で入れるファイル:\n${changed.replace(/^/gm, '    ')}`);
    } else {
      run('git', ['commit', '-m', 'glaictory を入れる'], { cwd: dir });
      run('git', ['push', '--force', '-u', 'origin', INSTALL_BRANCH], { cwd: dir });
      const prBody = [
        'glaictory の呼び出しワークフローと設定を入れます。',
        '',
        `- \`${CALLER_PATH}\`: 共通ワークフロー \`2bo/glaictory\` を呼ぶ`,
        '- `.glaictory/config.yml`: 設定 (既にあれば触らない)',
        '',
        ci.length > 0
          ? `判定役は CI (${ci.join(', ')}) の完了で起きます。違っていたら \`workflow_run.workflows\` を直してからマージしてください。`
          : 'CI のワークフローが見つかりませんでした。CI があるなら `workflow_run.workflows` をその name に直してからマージしてください。',
      ].join('\n');
      const existing = run('gh', ['pr', 'list', '-R', repo.nameWithOwner, '--head', INSTALL_BRANCH, '--json', 'url', '-q', '.[0].url']);
      const url = existing || run('gh', ['pr', 'create', '-R', repo.nameWithOwner, '--head', INSTALL_BRANCH, '--base', repo.defaultBranch, '--title', 'glaictory を入れる', '--body', prBody]);
      console.log(`  PR: ${url}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // secret: 足りないものだけ入れる
  const have = secretNames(repo.nameWithOwner);
  if (!have.has(SECRET_CLIENT_ID) || !have.has(SECRET_APP_KEY)) {
    if (!existsSync(APP_JSON)) console.log('  ! App がまだない: 先に node bin/glaictory.ts app');
    else if (dryRun) console.log('  [dry-run] App の Client ID と鍵を secret に入れる');
    else {
      setAppSecrets(repo.nameWithOwner);
      console.log('  App の Client ID と鍵を secret に入れた');
    }
  }
  if (!have.has(TOKEN)) {
    if (dryRun) console.log(`  [dry-run] ${TOKEN} を入れる (実行時に 1 回だけ聞く)`);
    else {
      setToken(repo.nameWithOwner, await claudeToken());
      console.log(`  ${TOKEN} を入れた`);
    }
  }

  for (const w of await warnings(repo, ci.length > 0)) console.log(`  ! ${w}`);
  return true;
}

function uninstall(name: string, dryRun: boolean): void {
  const repo = repoInfo(name);
  console.log(`\n== ${repo.nameWithOwner}: 対象から外れた`);
  if (!hasCaller(repo.nameWithOwner)) {
    console.log('  呼び出しワークフローはもうない');
    return;
  }
  if (dryRun) {
    console.log(`  [dry-run] ${CALLER_PATH} を消す PR を出す`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'glaictory-'));
  try {
    run('gh', ['repo', 'clone', repo.nameWithOwner, dir, '--', '--depth', '1', '--branch', repo.defaultBranch]);
    run('git', ['switch', '-c', UNINSTALL_BRANCH], { cwd: dir });
    run('git', ['rm', '-q', CALLER_PATH], { cwd: dir });
    run('git', ['commit', '-m', 'glaictory を外す'], { cwd: dir });
    run('git', ['push', '--force', '-u', 'origin', UNINSTALL_BRANCH], { cwd: dir });
    const body = [
      'targets.yml の対象から外れたので、glaictory の呼び出しワークフローを消します。マージすると工場は動かなくなります。',
      '',
      '`.glaictory/` (設定と学んだこと)、ラベル、secret は残します。要らなければ手で消してください。',
    ].join('\n');
    const existing = run('gh', ['pr', 'list', '-R', repo.nameWithOwner, '--head', UNINSTALL_BRANCH, '--json', 'url', '-q', '.[0].url']);
    const url = existing || run('gh', ['pr', 'create', '-R', repo.nameWithOwner, '--head', UNINSTALL_BRANCH, '--base', repo.defaultBranch, '--title', 'glaictory を外す', '--body', body]);
    console.log(`  PR: ${url}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function warnings(repo: Repo, hasCi = true): Promise<string[]> {
  const w: string[] = [];
  const have = secretNames(repo.nameWithOwner);
  const missing = SECRETS.filter((s) => !have.has(s));
  if (missing.length > 0) w.push(`secret が足りない: ${missing.join(', ')} (node bin/glaictory.ts install か token で入れる)`);
  const installed = await appInstalledOn(repo.nameWithOwner);
  if (installed === false) {
    const slug = existsSync(APP_JSON) ? readApp().slug : 'glaictory';
    w.push(`App が入っていない: https://github.com/apps/${slug}/installations/new からこのリポジトリを足す`);
  }
  if (!hasCi) w.push('CI のワークフローが見つからない: 自動マージの判定役は CI の完了で起きる');
  if (repo.ownerType === 'Organization') w.push('org のリポジトリ: .glaictory/config.yml の allowed_actors を必ず書く');
  if (repo.visibility !== 'PUBLIC') w.push('非公開: Actions は月 2,000 分の枠から引かれ、ブランチ保護は使えない (GitHub Free)');
  return w;
}

async function doctor(name: string): Promise<void> {
  const repo = repoInfo(name);
  const w = await warnings(repo, ciWorkflows(workflowNames(name)).length > 0);
  const others = othersWithPush(name);
  if (others.length > 0) w.unshift(`自分以外に書き込める人がいる (${others.join(', ')}): トークンを置かない`);
  if (!hasCaller(name)) w.unshift('呼び出しワークフローがない (install の PR がまだマージされていない?)');
  console.log(`${repo.nameWithOwner}: ${w.length === 0 ? 'OK' : ''}`);
  for (const x of w) console.log(`  ! ${x}`);
}

async function installAll(t: Targets, dryRun: boolean): Promise<void> {
  console.log(`対象 ${t.repos.length} 件${dryRun ? ' (dry-run)' : ''}`);
  const done: string[] = [];
  for (const r of t.repos) {
    try {
      if (await install(r, dryRun)) done.push(r);
    } catch (e) {
      console.log(`  ✗ 失敗: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
    }
  }
  // targets.yml から読んだときだけ、外れたリポジトリを片づけ、一覧を残す
  if (t.spec === null) return;
  const previous = readInstalled();
  const withCaller: string[] = [];
  for (const o of t.spec.owners) {
    for (const r of t.listing[o.owner] ?? []) {
      const full = `${o.owner}/${r.name}`;
      if (!r.isArchived && !t.repos.includes(full) && hasCaller(full)) withCaller.push(full);
    }
  }
  for (const r of removals(t.repos, previous, withCaller)) {
    try {
      uninstall(r, dryRun);
    } catch (e) {
      console.log(`  ✗ 失敗: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
    }
  }
  if (!dryRun) {
    writeInstalled(done);
    console.log(`\n入れたリポジトリ ${done.length} 件を ${INSTALLED} に書いた (ダッシュボードが読む)`);
  }
}

async function main(): Promise<void> {
  const { cmd, repos, dryRun, name } = parseArgs(process.argv.slice(2));
  if (cmd === 'app') {
    const app = await registerApp(name);
    console.log(`App を登録しました: ${app.name} (ID ${app.id})`);
    console.log(`鍵の置き場: ~/.config/glaictory/app.pem (他のユーザーは読めない)`);
    console.log(`次に、使うリポジトリへ App を入れてください: https://github.com/apps/${app.slug}/installations/new`);
  } else if (cmd === 'targets') {
    for (const r of targets(repos).repos) console.log(r);
  } else if (cmd === 'install') {
    await installAll(targets(repos), dryRun);
  } else if (cmd === 'token') {
    const list = targets(repos).repos.filter((r) => othersWithPush(r).length === 0);
    const token = await claudeToken();
    for (const r of list) {
      setToken(r, token);
      console.log(`${r}: ${TOKEN} を入れ替えた`);
    }
  } else if (cmd === 'secrets') {
    const app = readApp();
    for (const r of targets(repos).repos) {
      setAppSecrets(r);
      console.log(`${r}: ${SECRET_CLIENT_ID} と ${SECRET_APP_KEY} を入れた (App ${app.slug})`);
    }
  } else if (cmd === 'doctor') {
    for (const r of targets(repos).repos) await doctor(r);
  } else {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
