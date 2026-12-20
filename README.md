# GlAIctory

GitHub の issue / PR にラベルを付けると、Claude Code が設計・実装・レビューを進め、リスクの低い PR は自動でマージする。そのためのソフトウェア工場です。

- 動かすのは GitHub Actions と Claude Code ([claude-code-action](https://github.com/anthropics/claude-code-action)) だけ。Claude は Pro プラン、GitHub は Free で回る範囲で作ります。
- 各リポジトリには 20 行ほどの呼び出しワークフローだけを置き、中身はこのリポジトリの共通ワークフロー (`workflow_call`) を呼びます。
- 状態はすべて GitHub のラベルと issue のコメントに置きます。

読みは「グライクトリー」(GitHub + Claude + AI + factory)。

## いまの状態: P5 (判定は観察モード)

| 段階 | 中身 | 状態 |
|---|---|---|
| P0 | 共通ワークフローの骨組み、イベントの振り分け、`glaictory install` | 済 |
| P1 | 設計: issue に設計カードと図を書き、人の承認を待つ | 済 |
| P2 | 実装とレビュー | 済 |
| P3 | リスク判定と自動マージ (最初は記録だけ) | 済 (観察モード) |
| P4 | 複数リポジトリへの一括導入とダッシュボード (済)、複数の org (未着手) | 一部済 |
| P5 | レビュー内容の学習 | **ここ** |

P1 で動くのは設計だけです。issue に `glaictory` を付けると、Claude (設計役) がコードを読んで工場カードを書き、`glaictory:needs-you` を付けて返事を待ちます。

- 工場カード: 設計の要約、手順、Mermaid の図、触るファイル、受け入れ条件、検証コマンド、気をつけること、質問 (選択肢とおすすめ)
- `/glaictory approve` で承認すると受け入れ条件を固定する (指紋を残し、あとから書き換えない)。L (大きすぎる) は承認できず、分け方を提案する
- `/glaictory revise 直してほしいこと` で設計をやり直す。カードは同じコメントを書き換え、通知用に短いコメントを足す
- 設計役は Read / Glob / Grep しか使えず、書き込みの権限も持たない。出力は JSON スキーマで受け、別のジョブが検証してから App で書く
- あなた待ちの issue が `limits.waiting_for_you_max` 件 (初期値 3) あると、新しく着手しない

実装 (P2 の前半):

- `/glaictory approve` で承認すると、そのまま実装に進む。承認済みの issue でもう一度 `approve` すると、実装をやり直す (既定ブランチの最新から作り直し、PR があれば同じ PR を書き換える)。`glaictory:build` / `glaictory:build-only` のラベルでも始まる (工場カードがなければ issue の本文を設計として使う)
- 実装役 (Claude) は読み取りのトークンだけで作業ツリーを変える。Edit / Write / Bash を使えるが、Web は使えない。commit や push はしない
- 工場は変更をパッチにしてから、設計の検証コマンドを自分で実行して結果を残す (実装役の自己申告を信じない)
- 別のジョブが App のトークンでパッチを検証する。`.github/`、`.glaictory/`、秘密のファイル (dotenv) に触れる変更と 5 MB を超える変更は PR にしない。通れば `glaictory/issue-<番号>` に積んで PR を出す (`Closes #番号`)。やり直しでは同じブランチに上書きし、同じ PR を書き換える
- PR を出したら issue に `glaictory:needs-you` を付け、PR に `glaictory:review` を付けてレビューに回す

レビュー (P2 の後半):

- レビュー役 (Claude、初期値は opus) は Read / Glob / Grep だけで差分を読み、指摘を JSON で返す。工場が検証して PR のレビューとして書く。変更要求はしない。工場の PR は自分では承認できないので、最新コミットにチェック `glaictory/review` (レビュー中・直し中は pending、直すべき指摘なしで success、上限で残れば failure) を付ける。人の PR は nit だけなら承認する。やり直しが成功したら、工場の古い失敗の知らせは折りたたむ
- 指摘は行ごとのコメントにし、置き換えで直せるものは GitHub の提案 (suggestion) にする。差分の外の行への指摘は本文に回す
- 工場の PR (`glaictory/` のブランチ) で must / should があれば、直し役が同じブランチを直して push し、もう一度レビューに回す。指摘ごとに「直した (コミット)」か「直さなかった (理由)」を行コメントに返信し、直したもののスレッドは閉じる。nit には「直していない」と返す。周回は `limits.review_rounds` (初期値 3) まで。終わったら issue に知らせる
- 人の PR には提案だけ (`review.fix_human_prs: suggest`)。`glaictory:review-only` はどの PR でもレビューを書くだけ
- 周回は App が PR に `glaictory:review` を付け直して回す。bot の操作で動くのは、この組み合わせ (工場のブランチ、review ラベル、同じリポジトリ) だけ
- マージは人が決める (自動マージは下の判定で、`auto_merge.mode: on` のときだけ)

判定 (P3):

- 工場の PR のレビューが ✓ になったとき、または CI (`workflow_run`) が終わったときに、自動マージしてよいかを判定して PR に書く (1 つのコメントを書き換える)
- 条件は全部そろったときだけ ✓: 工場の PR、設計から承認された実装 (`build-only` は除く)、大きさが `auto_merge.sizes`、変更の行数とファイル数が上限以内 (private は `private_repos` の上限)、`deny_paths` に触れない、`glaictory/review` が ✓、検証コマンドが全部通った、CI が全部 ✓ (`checks` を書けばその名前)、下書きでない、競合なし、`glaictory:hold` が付いていない
- ブレーカー: 直近 7 日で工場の PR が `auto_merge.max_reverts_7d` (初期値 2) 件 revert されたら、自動マージを止める (revert のコミットと、GitHub の Revert ボタンの PR の両方を数える)
- レビュー役のモデルは変更のリスクで替える。工場の PR で、大きさ S、行数・ファイル数が自動マージの上限以内、`deny_paths` に触れないものは `models.review_low` (初期値 sonnet)、それ以外と人の PR は `models.review` (初期値 opus)。どちらにしたかと理由はレビューの要約に書く。`review_low: opus` にすると常に opus
- 隠しテスト: 工場の PR で受け入れ条件と検証コマンドがあるとき、レビュー役が受け入れ条件から新しいテストを書く (名前に `glaictory-hidden`)。工場がそれを作業ツリーに置いて設計の検証コマンドを実行し、コミットはしない。実装役と直し役は見ていないので、テストに合わせただけの実装を見つけられる。落ちて、外すと通るときは must の指摘にし、テストの中身と出力を見せて直し役に回す。外しても落ちるときは判定に使わない
- レビュー役は「検査のすり抜け」(テストを消す・スキップする、lint や型検査を緩める、CI や検査の設定を変える、失敗を握りつぶす) を必ず must にする
- 分からないことはマージしない側に倒す。CI を読むには App に **Checks: Read** の権限が要る (なければ「CI を読めなかった」でマージしない)
- `auto_merge.mode`: `observe` (初期値) は判定を書くだけ、`on` は squash でマージしてブランチを消す、`off` は判定もしない

学習 (P5):

- 毎日 1 回 (呼び出し側の `schedule`) と `/glaictory learn` で、前回のあとに増えた人の返事を集める: 設計への `/glaictory revise`、工場の issue や PR への人のコメントとレビュー (行コメントも)、マージせずに閉じた工場の PR、revert された工場の PR
- 材料があるときだけ、学習役 (Claude、読むだけ) が `.glaictory/memory.md` (このリポジトリで覚えたこと) を書き直す。材料がない日は Claude を呼ばない
- 書き直しは `glaictory/memory` のブランチの PR になる (1 本を書き換え続ける)。人がマージして初めて効く。`.glaictory/` は自動マージしない
- 設計役・実装役・レビュー役・直し役は `memory.md` を読んで従う。どこまで学んだかは `memory.md` の目印 (`learned-until`) で覚える

改善レポート:

- Claude が動くジョブ (設計・実装・レビュー・直し・学習) は、終わりに実行の記録を成果物 `glaictory-metrics-<役>` に残す: ターン数・時間・換算コスト、道具ごとの回数、失敗した呼び出しとエラーの先頭、断られた呼び出し、同じコマンドの繰り返し。コードやファイルの中身は残さない
- 週 1 回 (毎日の見回りで前回から 7 日たったとき) と `/glaictory kaizen` で、その間の工場の実行 (ジョブごとの時間と課金の分数、失敗) と記録を集め、改善役 (Claude、読むだけ) が無駄・つまずき・失敗と改善案を書く
- レポートはそのリポジトリの issue「glaictory 改善レポート」(ラベル `glaictory:kaizen`) にコメントで足していく。改善案は「glaictory 本体」と「このリポジトリ」に分ける
- 実行の記録を読むので、App に **Actions: Read** の権限が要る

## 入口

| 操作 | 入口 | すること (P1 以降) |
|---|---|---|
| issue に `glaictory` | design | 設計して人の確認を待つ |
| issue に `glaictory:build` | build | 設計済みとして実装 → レビュー → 判定 |
| issue に `glaictory:build-only` | build-only | 実装して PR を出すだけ。自動マージしない |
| PR に `glaictory:review` | review | レビューし、工場の PR なら直す。人の PR には提案コメントだけ |
| PR に `glaictory:review-only` | review-only | レビューコメントを書くだけ |
| `/glaictory approve` (または `ok`) | approve | 設計を承認して実装へ |
| 工場のブランチ (`glaictory/…`) の CI 完了 | judge | リスク判定 |
| 毎日 09:07 JST | daily | 止まった仕事の見回り、学習 |

動かせるのは `allowed_actors` の人だけです。空なら、個人リポジトリの持ち主だけが動かせます (org のリポジトリでは必ず書く)。bot の操作とフォークからのイベントでは動きません。

ラベル名は固定です (設定では変えられません)。入口の判定は専用のジョブを置かず、各ジョブの先頭で行います。関係ないイベントはジョブの `if` (ラベル名・コマンド・bot かどうか) で落とすので、ランナーを起こしません。Actions は 1 ジョブごとに 1 分切り上げで課金されるため、小さなジョブを増やさないようにしています。

## 入れ方

```sh
git clone git@github.com:2bo/glaictory.git && cd glaictory
node bin/glaictory.ts app                                    # GitHub App を登録 (最初の 1 回だけ)
node bin/glaictory.ts install --repo owner/name --dry-run   # 何をするかだけ見る
node bin/glaictory.ts install --repo owner/name             # ラベル・secret を入れ、PR を出す
node bin/glaictory.ts doctor  --repo owner/name             # secret・App・CI などの確認
```

`install` は足りない secret も入れます。App の Client ID と鍵は手元の `~/.config/glaictory/app.pem` から入れ、Claude の OAuth トークン (`claude setup-token` の値) は最初に 1 回だけ聞きます (画面には出しません)。トークンを作り直したら `node bin/glaictory.ts token` で全部の対象を入れ替えます。

### 対象の選び方

`--repo` を省くと `~/.config/glaictory/targets.yml` を読みます。対象のリポジトリ名は手元にだけ置きます。

```yaml
owners:                       # 持ち主ごとに名前のパターンで選ぶ (* だけ使える)
  2bo:
    repos: ["*"]
    exclude: [notes, "old-*"]
repos:                        # 1 つずつ書いてもよい
  - someone/app
```

アーカイブ済みとフォークはパターンでは選びません。`node bin/glaictory.ts targets` で、実際に選ばれるリポジトリを確かめられます。

`install` がすること:

1. 自分以外に書き込める人がいるリポジトリには入れない (Pro のトークンを抜き出せてしまうため)
2. 工場のラベルを作る (あれば色と説明を更新)
3. `.github/workflows/glaictory.yml` (呼び出し) と `.glaictory/config.yml` (設定、既にあれば触らない) を足す PR を出す。判定役を起こす CI の名前は、そのリポジトリのワークフロー (CI / test / check / lint / build を含む名前) から入れる
4. 足りない secret を入れる
5. App が入っていない、CI がない、org のリポジトリ、非公開リポジトリについて注意を出す
6. targets.yml から読んだときは、対象から外れたリポジトリに呼び出しワークフローを消す PR を出す (`.glaictory/`・ラベル・secret は残す)。入れたリポジトリの一覧を `~/.config/glaictory/repos.json` に書く

App をリポジトリに入れる操作だけは、GitHub の画面で行います (`doctor` が URL を出します)。

### ダッシュボード

Claude Code の mod (`/glaictory`) が横のペインに、監視するリポジトリ全部の工場の issue と PR を段階ごとに並べます。監視するのは `repos.json` と targets.yml の `repos:` に書いたリポジトリです。リポジトリが 2 つ以上あると、カードにリポジトリ名が付き、「あなた待ち」の数がリポジトリ別に出ます。

### GitHub App

工場の書き込み (PR・push・コメント) は自作の GitHub App が `glaictory[bot]` として行います。`GITHUB_TOKEN` で出した PR や push では CI が動かないためです。

`node bin/glaictory.ts app` はブラウザで GitHub の登録画面を開き、権限を入れた状態 (manifest) で App を作ります。

- 権限: Contents / Pull requests / Issues の読み書き、Metadata の読み取り。Workflows は渡さない
- Webhook なし、自分のアカウントだけで使う (public: false)
- 秘密鍵は `~/.config/glaictory/app.pem` (0600) にだけ置き、画面には出さない。`secrets` はこれを標準入力で `gh secret set` に渡す

登録したら、表示される URL から、使うリポジトリだけを選んで App を入れてください。

### secret

| 名前 | 中身 |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude setup-token` で作る。Pro の使用量から引かれる。自分しか書き込めないリポジトリにだけ置く |
| `GLAICTORY_CLIENT_ID` / `GLAICTORY_APP_KEY` | GitHub App の Client ID と秘密鍵。`glaictory secrets` が入れる。なければ受付のコメントは `GITHUB_TOKEN` で書く |

## 設定

`.glaictory/config.yml`。書かなかった項目は初期値です。ひな形は [templates/config.yml](templates/config.yml)。設定は PR のブランチではなく、既定ブランチのものを読みます。

## 安全のための決まり

- Claude が動くジョブは書き込み権限を持たない。書き込みは別のジョブが、出力を確かめてから行う (P1 以降)
- GitHub App には `workflows` の権限を渡さない。`.github/` と `.glaictory/` に触れる PR は自動マージしない
- 呼び出し側は `pull_request_target` を使わない
- 自動マージは最初の 4 週間は記録だけ (`auto_merge.mode: observe`)

## 開発

```sh
npm test   # node:test。依存はない
```

## ライセンス

MIT
