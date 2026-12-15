// GitHub REST API の小さなクライアント。テストでは fetch を差し替える。
export type Fetch = typeof fetch;

export type Comment = { id: number; node_id?: string; created_at?: string; body: string; html_url?: string; user: { login: string; type: string } };

// 工場の失敗の知らせ (目印つき、または目印を付ける前の版の文)
export const FAILED_MARKER = '<!-- glaictory:failed -->';
export function isFailureNotice(body: string): boolean {
  return body.includes(FAILED_MARKER) || /^glaictory: .*(結果を返さなかった|読めなかった|準備で失敗した)/.test(body);
}
export type Pull = {
  number: number;
  html_url: string;
  title?: string;
  state?: string;
  user?: { login: string; type: string };
  head: { ref: string; sha?: string; repo?: { full_name: string } | null };
  base?: { ref: string };
  body: string | null;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  draft?: boolean;
  mergeable?: boolean | null;
  labels?: { name: string }[];
};
export type CiState = { name: string; state: 'success' | 'failure' | 'pending' };
export type Review = { id: number; body: string | null; html_url?: string; user: { login: string; type: string }; commit_id?: string };
export type PullComment = { id: number; body: string; pull_request_review_id: number | null; in_reply_to_id?: number; user: { login: string; type: string } };
export type ReviewComment ={ path: string; line: number; start_line?: number; side: 'RIGHT'; start_side?: 'RIGHT'; body: string };
export type IssueArtifact ={ number: number; name: string; type: string; html_url: string };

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

  async req<T>(method: string, path: string, body?: unknown, apiVersion = '2022-11-28'): Promise<T> {
    const r = await this.f(`${this.api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': apiVersion,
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

  // ---- issue artifacts (issue に付ける HTML などの成果物。版の履歴が残る) ----
  static ARTIFACTS_API = '2026-03-10';

  artifacts(n: number): Promise<IssueArtifact[]> {
    return this.req('GET', `/repos/${this.repo}/issues/${n}/artifacts?per_page=100`, undefined, GitHub.ARTIFACTS_API);
  }

  createArtifact(n: number, a: { name: string; body: string; type: string }): Promise<IssueArtifact> {
    return this.req('POST', `/repos/${this.repo}/issues/${n}/artifacts`, a, GitHub.ARTIFACTS_API);
  }

  updateArtifact(n: number, num: number, a: { name?: string; body: string }): Promise<IssueArtifact> {
    return this.req('PATCH', `/repos/${this.repo}/issues/${n}/artifacts/${num}`, a, GitHub.ARTIFACTS_API);
  }

  // 同じ名前の artifact があれば書き換え (新しい版になる)、なければ作る
  async upsertArtifact(n: number, a: { name: string; body: string; type: string }): Promise<IssueArtifact> {
    const found = (await this.artifacts(n)).find((x) => x.name === a.name && x.type === a.type);
    return found ? this.updateArtifact(n, found.number, { body: a.body }) : this.createArtifact(n, a);
  }

  // ---- PR ----

  // このリポジトリのブランチ head から出ている開いた PR (なければ null)
  async openPull(head: string): Promise<Pull | null> {
    const owner = this.repo.split('/')[0];
    const got = await this.req<Pull[]>('GET', `/repos/${this.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}`);
    return got[0] ?? null;
  }

  createPull(p: { title: string; head: string; base: string; body: string }): Promise<Pull> {
    return this.req('POST', `/repos/${this.repo}/pulls`, p);
  }

  updatePull(n: number, p: { title?: string; body?: string }): Promise<Pull> {
    return this.req('PATCH', `/repos/${this.repo}/pulls/${n}`, p);
  }

  pull(n: number): Promise<Pull> {
    return this.req('GET', `/repos/${this.repo}/pulls/${n}`);
  }

  async reviews(n: number): Promise<Review[]> {
    return this.req('GET', `/repos/${this.repo}/pulls/${n}/reviews?per_page=100`);
  }

  // PR の行コメント (レビューのコメントの全部)
  async reviewComments(n: number): Promise<PullComment[]> {
    const all: PullComment[] = [];
    for (let page = 1; page <= 10; page++) {
      const got = await this.req<PullComment[]>('GET', `/repos/${this.repo}/pulls/${n}/comments?per_page=100&page=${page}`);
      all.push(...got);
      if (got.length < 100) break;
    }
    return all;
  }

  replyToReviewComment(n: number, commentId: number, body: string): Promise<PullComment> {
    return this.req('POST', `/repos/${this.repo}/pulls/${n}/comments/${commentId}/replies`, { body });
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const r = await this.req<{ data?: T; errors?: { message: string }[] }>('POST', '/graphql', { query, variables });
    if (r.errors?.length) throw new Error(`GraphQL: ${r.errors.map((e) => e.message).join('; ').slice(0, 300)}`);
    return r.data as T;
  }

  // 行コメントのスレッドを閉じる (直した指摘)。スレッドの最初のコメントの番号で探す
  async resolveThreads(n: number, firstCommentIds: number[]): Promise<number> {
    if (firstCommentIds.length === 0) return 0;
    const [owner, name] = this.repo.split('/');
    const d = await this.graphql<{ repository: { pullRequest: { reviewThreads: { nodes: { id: string; isResolved: boolean; comments: { nodes: { databaseId: number }[] } }[] } } } }>(
      'query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){nodes{id isResolved comments(first:1){nodes{databaseId}}}}}}}',
      { o: owner, n: name, p: n },
    );
    let done = 0;
    for (const t of d.repository.pullRequest.reviewThreads.nodes) {
      const first = t.comments.nodes[0]?.databaseId;
      if (t.isResolved || first === undefined || !firstCommentIds.includes(first)) continue;
      await this.graphql('mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{id}}}', { t: t.id });
      done++;
    }
    return done;
  }

  // 工場は変更要求をしない。承認 (APPROVE) は人の PR で直すべき指摘がないときだけ (自分の PR は承認できない)
  createReview(n: number, r: { commit_id: string; body: string; comments: ReviewComment[]; event?: 'COMMENT' | 'APPROVE' }): Promise<Review> {
    return this.req('POST', `/repos/${this.repo}/pulls/${n}/reviews`, { ...r, event: r.event ?? 'COMMENT' });
  }

  // コミットの状態 (PR のチェック欄に出る)。工場の PR のレビュー結果を glaictory/review として付ける
  setStatus(sha: string, s: { state: 'pending' | 'success' | 'failure' | 'error'; description: string; target_url?: string; context?: string }): Promise<unknown> {
    return this.req('POST', `/repos/${this.repo}/statuses/${sha}`, { context: 'glaictory/review', ...s, description: s.description.slice(0, 140) });
  }

  // 工場の古い失敗の知らせを「古い (outdated)」として折りたたむ。やり直しが成功したときに呼ぶ
  async minimizeFailures(n: number): Promise<number> {
    let done = 0;
    for (const c of await this.comments(n)) {
      if (c.user.type !== 'Bot' || !c.node_id || !isFailureNotice(c.body)) continue;
      try {
        await this.graphql('mutation($id:ID!){minimizeComment(input:{subjectId:$id,classifier:OUTDATED}){minimizedComment{isMinimized}}}', { id: c.node_id });
        done++;
      } catch (err) {
        console.warn(`折りたためなかった: ${err instanceof Error ? err.message : err}`);
      }
    }
    return done;
  }

  // ---- 自動マージの判定と実行 ----

  async pullFiles(n: number): Promise<string[]> {
    const all: string[] = [];
    for (let page = 1; page <= 30; page++) {
      const got = await this.req<{ filename: string; previous_filename?: string }[]>('GET', `/repos/${this.repo}/pulls/${n}/files?per_page=100&page=${page}`);
      for (const f of got) all.push(f.filename, ...(f.previous_filename ? [f.previous_filename] : []));
      if (got.length < 100) break;
    }
    return [...new Set(all)];
  }

  async isPrivate(): Promise<boolean> {
    return (await this.req<{ private: boolean }>('GET', `/repos/${this.repo}`)).private;
  }

  // コミットの状態 (statuses) を context ごとに最新だけ
  async statuses(sha: string): Promise<{ context: string; state: string }[]> {
    const r = await this.req<{ statuses: { context: string; state: string }[] }>('GET', `/repos/${this.repo}/commits/${sha}/status`);
    return r.statuses;
  }

  // CI の結果: statuses と check runs。工場自身 (glaictory) のものは除く。check runs が読めなければ null
  async ci(sha: string): Promise<CiState[] | null> {
    const out: CiState[] = [];
    for (const s of await this.statuses(sha)) {
      if (s.context.startsWith('glaictory')) continue;
      out.push({ name: s.context, state: s.state === 'success' ? 'success' : s.state === 'pending' ? 'pending' : 'failure' });
    }
    try {
      const r = await this.req<{ check_runs: { name: string; status: string; conclusion: string | null }[] }>('GET', `/repos/${this.repo}/commits/${sha}/check-runs?per_page=100`);
      for (const c of r.check_runs) {
        if (c.name.startsWith('glaictory')) continue;
        const state = c.status !== 'completed' ? 'pending' : ['success', 'neutral', 'skipped'].includes(c.conclusion ?? '') ? 'success' : 'failure';
        out.push({ name: c.name, state });
      }
    } catch (err) {
      if (String(err).includes(' 403 ')) return null;
      throw err;
    }
    return out;
  }

  // 直近 days 日に既定ブランチで revert された、工場の PR (glaictory/ のブランチ) の番号。
  // revert のコミット (This reverts commit <sha>) と、GitHub の Revert ボタンの PR (Reverts owner/repo#N) の両方を見る
  async revertedFactoryPrs(days = 7, now = new Date()): Promise<number[]> {
    const since = new Date(now.getTime() - days * 86400_000).toISOString();
    const found = new Set<number>();
    const commits = await this.req<{ sha: string; commit: { message: string } }[]>('GET', `/repos/${this.repo}/commits?since=${since}&per_page=100`);
    for (const c of commits) {
      for (const m of c.commit.message.matchAll(/This reverts commit ([0-9a-f]{7,40})/g)) {
        const prs = await this.req<{ number: number; head: { ref: string } }[]>('GET', `/repos/${this.repo}/commits/${m[1]}/pulls`).catch(() => []);
        for (const p of prs) if (p.head.ref.startsWith('glaictory/')) found.add(p.number);
      }
      for (const m of c.commit.message.matchAll(/Reverts [\w.-]+\/[\w.-]+#(\d+)/g)) {
        const p = await this.pull(Number(m[1])).catch(() => null);
        if (p?.head.ref.startsWith('glaictory/')) found.add(p.number);
      }
    }
    return [...found].sort((a, b) => a - b);
  }

  mergePull(n: number, sha: string, title: string): Promise<{ merged: boolean; sha: string }> {
    return this.req('PUT', `/repos/${this.repo}/pulls/${n}/merge`, { merge_method: 'squash', sha, commit_title: title });
  }

  async deleteBranch(ref: string): Promise<void> {
    try {
      await this.req('DELETE', `/repos/${this.repo}/git/refs/heads/${ref.split('/').map(encodeURIComponent).join('/')}`);
    } catch (e) {
      if (!String(e).includes(' 422 ') && !String(e).includes(' 404 ')) throw e;
    }
  }

  // ラベル付きの開いている issue の数 (PR を除く)
  async countOpen(label: string): Promise<number> {
    const got = await this.req<Issue[]>('GET', `/repos/${this.repo}/issues?state=open&per_page=100&labels=${encodeURIComponent(label)}`);
    return got.filter((i) => !i.pull_request).length;
  }
}
