# 実機確認（realcheck）

開発中の検証は、モックの CodeCommit と一時 git リポジトリで行ってきた。実際の
AWS でしか確かめられない点を、検証用のリポジトリ 1 つに対して一度に確かめるのが
`scripts/realcheck/realcheck.mjs` である。結果は 1 つの Markdown ファイルに
まとまるので、それを貼り返せば仕様や実装を直せる。

## 作るもの・消すもの

- 作る: CodeCommit リポジトリ `lazycc-realcheck-<日時>` を 1 つ。同じ名前が
  既にあれば何もせずに止まる。中にブランチ `main`・`feature/one`・`feature/two`・
  `feature/rename` と PR 3〜4 本を作り、コメント・承認・マージ・クローズをする。
  PR 1 本に承認ルールを足して override し、最後にルールを消す。
- 消す: 最後にそのリポジトリを削除する（`--keep` なら残す）。削除の前に名前が
  `lazycc-realcheck-` で始まり、この実行で作ったものであることを確かめる。
- 触らない: 既存のリポジトリ、`~/.config/lazycc` と `~/.local/state/lazycc`
  （作業ディレクトリ内の別の場所を使う）、git のグローバル設定（必要な設定は
  環境変数で渡す）。
- 実行前に作るもの・消すものを表示し、`yes` と入力するまで始めない。

途中で Ctrl+C しても、リポジトリを消してからそこまでのレポートを書いて終わる。
消せなかったとき（ネットワーク断、作成の再試行で作られたか分からないときなど）は
レポートと画面にリポジトリ名が出るので、
`aws codecommit delete-repository --repository-name lazycc-realcheck-…` で消す。

## 実行する

所要時間は 3〜5 分。未公開なので npm ではなく GitHub から clone してビルドする。

### CloudShell（推奨）

CloudShell の Node での起動と TUI も同時に確かめられる。ホーム（1 GB）ではなく
`/tmp` に置く（`node_modules` が約 270 MB。`/tmp` はセッション終了で消える）。

```bash
cd /tmp
git clone https://github.com/watany-dev/lazycodecommit.git
cd lazycodecommit
npx -y bun@1.4.4 install --frozen-lockfile
npx -y bun@1.4.4 run build
pip install --user git-remote-codecommit   # 任意: grc の clone も確かめる
node scripts/realcheck/realcheck.mjs --region ap-northeast-1
```

HTTPS の clone には、git に CodeCommit の credential helper が設定されていれば
それを使い（レポートには有無だけを書く）、なければこの実行の間だけ `aws codecommit credential-helper` を足す。

### 手元の clone

Bun が入っていれば `bun install && bun run build` のあと、同じく
`bun run realcheck -- --region <region> --profile <profile>`。SSO の期限切れの
確認は手元でしかできない（下記）。

### オプション

| オプション | 確かめられること |
| --- | --- |
| `--profile <name>` | 実行する identity（省略時は SDK の既定） |
| `--other-profile <name>` | 他人のコメント・承認で `lastActivityDate` が動くか、承認待ちに出るか（ADR 0005, 0006） |
| `--sso-expired-profile <name>` | `aws sso logout` 済みの SSO プロファイルで、サインインし直す案内が出るか |
| `--limited-profile <name>` | CodeCommit の権限がない identity で、拒否されたアクション名が出るか |
| `--ci-project <name>`、`--ci-pipeline <name>` | 既存の CodeBuild プロジェクトとパイプラインの直近の実行を読み、lazycc が一致に使うフィールドがあるか、`ci` を設定した `pr view` が動くか（ADR 0010）。読むだけで、ビルドの開始や設定の変更はしない。`codebuild:ListBuildsForProject`・`BatchGetBuilds`・`codepipeline:ListPipelineExecutions` が要る |
| `--ssh` | SSH の clone（IAM の SSH 公開鍵と `~/.ssh/config` の `User` が必要） |
| `--keep` | リポジトリと作業ディレクトリを残す（コンソールで見るときに使う） |
| `--no-redact` | レポートのアカウント ID と IAM ユーザー名・セッション名を伏せない |

2 つ目の identity は、CloudShell なら同じアカウントのロールを引き受ける
プロファイルを `~/.aws/config` に書けば作れる。

```ini
[profile realcheck-other]
role_arn = arn:aws:iam::<ACCOUNT>:role/<CodeCommit を使えるロール>
credential_source = EcsContainer

[profile realcheck-limited]
role_arn = arn:aws:iam::<ACCOUNT>:role/<CodeCommit の権限がないロール>
credential_source = EcsContainer
```

## 結果を返す

終わるとカレントディレクトリに `lazycc-realcheck-<日時>.md` ができる。
CloudShell なら「アクション → ファイルのダウンロード」で取り出し、スレッドに
添付するか貼る。アカウント ID は `<ACCOUNT>`、IAM ユーザー名は `<USER>`、
引き受けたロールのセッション名（メールアドレスのことが多い）は `<SESSION>` に
置き換え済み。ビルドを始めた人は種類（`principal` など）だけを書く。ロール名は残る。

レポートの先頭に「Differences and failures」がある。

- **DIFF**: CodeCommit の応答が lazycc のコードの前提と違う（エラー名、応答の
  フィールド、`lastActivityDate` が動かない操作など）。ソースのどこの前提かを
  併記している。仕様か実装を直す対象。
- **FAIL**: lazycc 自身の不具合（終了コードや案内文が想定と違う）。
- PASS / SKIP / INFO はそのとおり。INFO は前提がなく記録だけするもの。

「Check by hand」の項目は自動では判定できないので、`--keep` で実行して
コンソールで開き、違っていたものを書き添える。

## 確かめる項目と出典

| 項目 | 出典 |
| --- | --- |
| コメント（インライン・返信）、リアクション、タイトル変更、push、他人のコメント・承認・取り消しで `lastActivityDate` が動くか | ADR 0006 |
| 他人から見て承認待ちに出るか、承認が ARN で記録されるか | ADR 0005 |
| `CodeCommitApprovers:<アカウント>:<名前>` のルールが 2 つ目の identity の承認を数えるか（セッション名・ロール名・`*<セッション名>`。`--other-profile` が要る） | ADR 0005、#153、`core/inbox.ts` matchesMember |
| `GetPullRequest` の応答に lazycc が読むフィールドがすべてあるか | `aws/codecommit.ts` toPullRequest |
| 作成者が自分の PR の承認ルールを override できるか、評価と `GetPullRequestOverrideState` が override した人を返すか、push の後も override が残るか（「残る」なら ADR 0012 の Consequences を見直す）、取り消しでルールが戻るか | ADR 0012、`core/pr.ts` overridePullRequest |
| 自分の PR の承認、fast-forward できないとき、ソースが動いたときのエラー名と案内 | #12、`aws/errors.ts` |
| ファイルのパスへの `GetFolder`、存在しないファイル・ref・ブランチのエラー名 | #22、`core/browse.ts` |
| 7 文字のコミット ID を `GetFolder` / `GetCommit` が受けないこと（2026-11-18 に実機で確認）と、`browse --ref <短い ID>` が 40 桁を求める案内で終わるか | #22、#23、`core/browse.ts` |
| HTTPS・grc・SSH の clone と、その clone 内での `pr list` と `pr checkout` | #9、#10、#11 |
| 期限切れの SSO、権限不足での案内 | #7、`aws/errors.ts` |
| 同じ `clientRequestToken` での再投稿が最初のコメントを返すか（先端が進んだ後も）、内容を変えると拒否されるか、古い先端に投稿できるか | ADR 0009、`core/commentDrafts.ts` |
| CodeBuild のビルドに `buildStatus`・アカウント入りの ARN・40 桁の `resolvedSourceVersion` があるか、CodePipeline の実行の `sourceRevisions` にコミット ID があるか、`ci` を設定した `pr view` が結果を読み、名前の誤りをエラー行にして終了コード 0 で終わるか | ADR 0010、`aws/ci.ts` |
| 手で: `pr view` が出すビルド・実行の URL がその実行のページを開くか | ADR 0010 |
| CloudShell の Node での npx 起動、起動時間（300 ms） | #2、#3、#7 |
| 各 TUI（レビュー、PR 一覧、ブランチ、ブラウズ、ホーム）が描画され q で終わるか | #10、#11、#22、#27 |
| clone URL が `core/remote.ts` の形にあうか、呼び出し元 ARN の形 | `core/remote.ts`、`core/inbox.ts` |
| push の後に、PR ID だけで `GetCommentsForPullRequest` を呼んで push 前のコメントが返るか（新しい先端の組で絞ると返らないことは 2026-11-18 に実機で確認済み） | `aws/review.ts` getComments |
| rename したファイルを `GetDifferences` がどう返すか、その変更前側へのコメントを旧パス・新パスのどちらで受けるか、手で: コンソールがどちらをどこに出すか | `tui/components/PullRequestDetail.tsx` getLocationFromLine、`core/commentDrafts.ts` lineReader |
| 10,240 文字の ASCII・日本語、5,120 個の絵文字（UTF-16 で 10,240）のコメントが通り、10,241 文字が拒否されるか（上限が何で数えるか） | `tui/components/CommentInput.tsx` COMMENT_MAX_LENGTH、#99 |
| 151 文字のタイトルが拒否されるか、3 バイト文字 150 文字が通るか（上限が文字数か） | `core/pr.ts` checkLengths |
| 手で: トークンを何日覚えているか（自動では確かめない。日をまたいだ再試行で二重投稿しないかは使って確かめる） | ADR 0009 |
| 手で: コンソール URL（PR、browse、短い ID）、BEFORE 側インラインコメントの行、GovCloud・中国リージョンの URL | #8、#10、#22、#23 |

## AWS Emulator で試す

AWS アカウントなしで通しで動かすなら [emulator.md](emulator.md)。Emulator は本物と
違うところがあり、実機確認の代わりにはならない。

## モックで試す

`bun run build` のあと `bun run realcheck:mock`。`mock-server.mjs` は lazycc が
前提にしているとおりに答えるので、すべて PASS になる。実機のレポートとの違いが
そのままモック（と前提）との差になる。スクリプトを変えたらこれで確かめる。

## 性能を測る

`bun run build` のあと、realcheck と同じ場所で
`bun run perf:real -- --region <region> [--repo <name>] [--pr <id>] [--profile <name>]`。
読むだけで、何も作らず変えない。1 回の呼び出しの遅延、同時に何本でスロットリングが
始まるか、コメントの `reactionCounts`（#101）、lazycc の主なコマンドの所要時間を、
端末 1 画面ほどの Markdown で出す。`--repo` を省くとリージョンの最初のリポジトリを
読む。リポジトリ名はレポートに出さない。
