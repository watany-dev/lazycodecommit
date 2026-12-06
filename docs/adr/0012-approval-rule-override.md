# ADR 0012: 承認ルールの override

## Status

Proposed.

## Context

急ぎの修正で承認ルールを外してマージしたいとき、CodeCommit では
`OverridePullRequestApprovalRules` を使う。lazycc にはこれがなく、そのときだけ
コンソールを開く必要があった。表示の側では、ホーム、ブランチ表、`pr status` は
評価結果の `overridden` を見て `rules overridden` と出すが、レビュー画面の
「Rules:」行は `approved` だけを見ていた。

AWS のドキュメントと SDK から確かめたこと:

- `OverridePullRequestApprovalRules` は `pullRequestId`、`revisionId`、
  `overrideStatus`（`OVERRIDE` か `REVOKE`）を取る。古い revision なら
  `RevisionNotCurrentException`、override 済みに `OVERRIDE` すると
  `OverrideAlreadySetException`、閉じた PR は `PullRequestAlreadyClosedException`。
- 作成者を拒む例外はない。作成者も override できる前提にする（実機で確かめる）。
- override した人は `GetPullRequestOverrideState` の `overrider` と、アクティビティの
  `PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN` に残る。理由を書く欄はない。
- マージしたあとは override を取り消せない。
- push で revision が変わったとき override が残るかは、ドキュメントに書かれていない。

仕様を Lean 4 の小さなモデルに落として調べた（プロジェクトのファイル
`lean-spec-check/Override.lean`）。わかったのは次の3点。

1. 満たされていないルールがない PR に override しても今は何も変わらない。だが
   override が push 後も残るなら、次の revision で落ちたルールを黙って素通りさせる。
2. override が push 後も残るなら、`pr override` と `pr merge` の間に push された
   誰も見ていないコミットがマージされうる。CLI の `pr merge` は自分で読み直した
   ソースコミットを渡すので、`TipOfSourceReferenceIsDifferentException` では
   止まらない。レビュー画面のマージは画面のソースコミットを渡すので止まる。
3. レビュー画面の「Rules:」行は `approved` だけを見ているので、CodeCommit が
   override で `approved` を立てなければ、マージできる PR を「✗ Not approved」と出す。

## Decision

- CLI に `lazycc pr override [<id>] [--revoke]` を足す。形は `pr approve` に揃え、
  id を省くと今のブランチの PR を対象にする。確認は挟まない（`pr merge` や
  `pr close` と同じく、サブコマンドを打つことを意思表示とみなす）。
- レビュー画面に `O` を足す。override されていなければ override し、されていれば
  取り消す。どちらも確認を挟み、override の確認には満たされていないルールの名前を
  出す。
- 満たされていないルールがなく、override もされていないときは、CLI も画面も
  「nothing to override」と断る（Lean の 1）。
- すでに望んだ状態なら何もせず成功にする。override 済みへの override、
  override されていない PR の取り消し、競合した `OverrideAlreadySetException` が
  これに当たる。CLI は終了コード 0 で、その旨を出す。
- override 済みの PR では、レビュー画面と `pr status` が
  `GetPullRequestOverrideState` を 1 回呼び、`overridden by <名前>` と出す。
  呼ぶのは評価結果が `overridden` のときだけにする。ホームとブランチ表は今の
  `rules overridden` のままにする。`pr status --json` には `overriddenBy` を足す。
- レビュー画面の「Rules:」行は override を `approved` より先に見る（Lean の 3）。
- マージは変えない。`pr merge --override` のような合わせ技は作らない。マージが
  `PullRequestApprovalRulesNotSatisfiedException` で断られたら、override の方法を
  添える（CLI は `lazycc pr override`、画面は `O`）。
- 理由を書く欄は作らない。残したければコメントで書く。
- 実機確認（realcheck）に、作成者が override できるか、push 後に override が
  残るかを足す。

## Consequences

- コンソールを開かずに override と取り消しができる。必要な IAM 権限は
  `codecommit:OverridePullRequestApprovalRules` と
  `codecommit:GetPullRequestOverrideState`。
- override が push 後も残ると実機でわかった場合、Lean の 2 の穴は CodeCommit
  そのものの性質で、コンソールでも同じことが起きる。そのときは lazycc の
  `pr override` の出力で、push されると override が残ったままになることを
  知らせるか、改めて決める。
