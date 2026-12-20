// GitHub App を manifest で登録し、その鍵を各リポジトリの secret に入れる。
// 秘密鍵は ~/.config/glaictory/app.pem (0600) にだけ置き、画面にもログにも出さない。
import { execFileSync } from 'node:child_process';
import { createSign, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CONFIG_DIR = join(homedir(), '.config', 'glaictory');
export const APP_JSON = join(CONFIG_DIR, 'app.json');
export const APP_PEM = join(CONFIG_DIR, 'app.pem');
export const SECRET_CLIENT_ID = 'GLAICTORY_CLIENT_ID';
export const SECRET_APP_KEY = 'GLAICTORY_APP_KEY';

export type AppInfo = { id: number; slug: string; client_id: string; html_url: string; name: string };

const HOME = 'https://github.com/2bo/glaictory';

// 工場の手として要る権限だけ。workflows は渡さない (.github/workflows/ を書き換えさせない)。
export function manifest(name: string, redirectUrl: string): Record<string, unknown> {
  return {
    name,
    url: HOME,
    description: 'GlAIctory: GitHub のラベルで動くソフトウェア工場の手 (PR・push・コメント)',
    hook_attributes: { url: HOME, active: false },
    redirect_url: redirectUrl,
    public: false,
    default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', statuses: 'write', metadata: 'read' },
    default_events: [],
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function readApp(): AppInfo {
  if (!existsSync(APP_JSON) || !existsSync(APP_PEM)) {
    throw new Error(`App がまだありません。先に node bin/glaictory.ts app を実行してください (${APP_JSON})`);
  }
  return JSON.parse(readFileSync(APP_JSON, 'utf8')) as AppInfo;
}

// ブラウザで GitHub の登録画面を開き、戻ってきた code を App の情報と鍵に替える。
export async function registerApp(name: string): Promise<AppInfo> {
  if (existsSync(APP_JSON)) {
    throw new Error(`もう登録済みです (${APP_JSON})。作り直すならこのファイルと app.pem を消してから`);
  }
  const state = randomBytes(16).toString('hex');
  let port = 0; // listen のときに決まる。close のあとは server.address() が null になるので控えておく
  let done = false;
  return await new Promise<AppInfo>((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (done) {
        // 登録のあとに届いた読み込み (favicon など) には応えない
        res.writeHead(410).end();
        return;
      }
      if (url.pathname === '/') {
        const m = JSON.stringify(manifest(name, `http://localhost:${port}/callback`));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html><meta charset="utf-8"><title>glaictory</title>
<form method="post" action="https://github.com/settings/apps/new?state=${state}">
<input type="hidden" name="manifest" value="${escapeHtml(m)}">
<p>GitHub の App 登録画面へ移ります。</p><button>進む</button></form>
<script>document.forms[0].submit()</script>`);
        return;
      }
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get('code');
      if (url.searchParams.get('state') !== state || !code || !/^[\w-]+$/.test(code)) {
        res.writeHead(400).end('state か code が正しくありません');
        return;
      }
      done = true; // code は 1 回しか使えないので、ここから先の要求は受けない
      try {
        const r = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
          method: 'POST',
          headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
        });
        if (!r.ok) throw new Error(`GitHub が ${r.status} を返しました`);
        const j = (await r.json()) as AppInfo & { pem: string };
        mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
        writeFileSync(APP_PEM, j.pem, { mode: 0o600 });
        chmodSync(APP_PEM, 0o600);
        // client_secret と webhook_secret は使わないので保存しない
        const info: AppInfo = { id: j.id, slug: j.slug, client_id: j.client_id, html_url: j.html_url, name: j.name };
        writeFileSync(APP_JSON, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<meta charset="utf-8"><p>登録できました。このタブは閉じてかまいません。</p>');
        server.close();
        server.closeAllConnections();
        resolve(info);
      } catch (e) {
        res.writeHead(500).end('登録の受け取りに失敗しました。端末を見てください');
        server.close();
        server.closeAllConnections();
        reject(e);
      }
    });
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as { port: number }).port;
      const local = `http://localhost:${port}/`;
      console.log(`ブラウザで開きます: ${local}`);
      try {
        execFileSync('open', [local]);
      } catch {
        console.log('開けなかったので、上の URL を手で開いてください');
      }
    });
    setTimeout(() => {
      server.close();
      reject(new Error('10 分たっても戻ってこなかったので止めました'));
    }, 10 * 60 * 1000).unref();
  });
}

// App の Client ID と秘密鍵を、リポジトリの secret に入れる。鍵は標準入力で渡す。
export function setAppSecrets(repo: string): void {
  const app = readApp();
  execFileSync('gh', ['secret', 'set', SECRET_CLIENT_ID, '-R', repo, '--body', app.client_id], { stdio: ['ignore', 'ignore', 'inherit'] });
  execFileSync('gh', ['secret', 'set', SECRET_APP_KEY, '-R', repo], {
    input: readFileSync(APP_PEM),
    stdio: ['pipe', 'ignore', 'inherit'],
  });
}

// App として名乗る 10 分の JWT (RS256)。鍵は手元の app.pem から読み、外には出さない。
export function appJwt(now = Math.floor(Date.now() / 1000)): string {
  const app = readApp();
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: app.client_id })}`;
  const sig = createSign('RSA-SHA256').update(body).sign(readFileSync(APP_PEM)).toString('base64url');
  return `${body}.${sig}`;
}

// App がそのリポジトリに入っているか。分からないとき (App がない・通信の失敗) は null
export async function appInstalledOn(repo: string): Promise<boolean | null> {
  if (!existsSync(APP_JSON) || !existsSync(APP_PEM)) return null;
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/installation`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${appJwt()}`, 'x-github-api-version': '2022-11-28' },
    });
    if (r.status === 404) return false;
    return r.ok ? true : null;
  } catch {
    return null;
  }
}
