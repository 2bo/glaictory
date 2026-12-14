// GitHub REST API の小さなクライアント。テストでは fetch を差し替える。
export type Fetch = typeof fetch;

export type Comment = { id: number; body: string; html_url?: string; user: { login: string; type: string } };
export type Issue = {
  number: number;
  title: string;
  body: string | null;
  state: string;
  user: { login: string };
  labels: { name: string }[];
  pull_request?: unknown;
};

// Node の型の取り除きで動かすので、コンストラクタ引数のプロパティ (private x) は使わない
export class GitHub {
  token: string;
  repo: string;
  f: Fetch;
  api: string;
  constructor(token: string, repo: string, f: Fetch = fetch, api = 'https://api.github.com') {
    this.token = token;
    this.repo = repo;
    this.f = f;
    this.api = api;
  }

  async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.f(`${this.api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`GitHub ${method} ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    return (r.status === 204 ? null : await r.json()) as T;
  }

  issue(n: number): Promise<Issue> {
    return this.req('GET', `/repos/${this.repo}/issues/${n}`);
  }

  async comments(n: number): Promise<Comment[]> {
    const all: Comment[] = [];
    for (let page = 1; page <= 10; page++) {
      const got = await this.req<Comment[]>('GET', `/repos/${this.repo}/issues/${n}/comments?per_page=100&page=${page}`);
      all.push(...got);
      if (got.length < 100) break;
    }
    return all;
  }

  comment(n: number, body: string): Promise<Comment> {
    return this.req('POST', `/repos/${this.repo}/issues/${n}/comments`, { body });
  }

  editComment(id: number, body: string): Promise<Comment> {
    return this.req('PATCH', `/repos/${this.repo}/issues/comments/${id}`, { body });
  }

  addLabels(n: number, labels: string[]): Promise<unknown> {
    return this.req('POST', `/repos/${this.repo}/issues/${n}/labels`, { labels });
  }

  async removeLabel(n: number, label: string): Promise<void> {
    try {
      await this.req('DELETE', `/repos/${this.repo}/issues/${n}/labels/${encodeURIComponent(label)}`);
    } catch (e) {
      if (!String(e).includes(' 404 ')) throw e;
    }
  }

  // ラベル付きの開いている issue の数 (PR を除く)
  async countOpen(label: string): Promise<number> {
    const got = await this.req<Issue[]>('GET', `/repos/${this.repo}/issues?state=open&per_page=100&labels=${encodeURIComponent(label)}`);
    return got.filter((i) => !i.pull_request).length;
  }
}
