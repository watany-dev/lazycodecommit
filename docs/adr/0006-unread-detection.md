# ADR 0006: 未読判定

## Status

Accepted.

## Context

仕様書は、PR の `lastActivityDate` がローカルに保存した最終閲覧時刻より新しければ
未読とする。コメント投稿で `lastActivityDate` が更新されるかは確認していない。

API リファレンスの記述は「The day and time of the last user or system activity on
the pull request」だけで、どの操作が含まれるかは書かれていない
（[PullRequest](https://docs.aws.amazon.com/codecommit/latest/APIReference/API_PullRequest.html)）。
この判断の時点では実機で確かめる AWS 環境がない。

## Decision

- 未読は `lastActivityDate` と最終閲覧時刻の比較で判定する（仕様書のまま）。
- フェーズ3（ホーム）の完了条件に、次の実機確認を加える。
  - 他人がコメントを投稿したとき、インラインコメントと返信を含めて
    `lastActivityDate` が更新されるか。
  - 承認、承認取り消し、ソースブランチへの push で更新されるか。
- 更新されない操作があれば、その操作の最新日時もあわせて見る。コメントなら
  `GetCommentsForPullRequest` の最新の作成日時を使う。

## Consequences

- フェーズ1〜2の実装はこの判断に依存しない。
- 確認結果はこの ADR に追記する。
- 確認は `scripts/realcheck/realcheck.mjs` で行う（[手順](../dev/real-aws-check.md)）。

## 実機の結果（2026-11-18、ap-northeast-1）

自分の操作では、コメント・インラインコメント・返信・タイトル変更・ソースブランチへの
push で `lastActivityDate` が動いた。リアクションでは動かなかった。他人の操作は
`--other-profile` なしで回したため未確認。

リアクションは未読の理由にしない。GitHub もリアクションでは通知しない。拾うには
コメントごとに `GetCommentReactions` を呼ぶことになり、ホームを開くたびの呼び出しが
コメント数に比例して増え、見合わない。realcheck は、リアクションで動かないことを
DIFF ではなく INFO として記録する。

## 追記: 既読にする値と時機（#127）

最終閲覧時刻（いまの時刻）を保存し、レビュー画面を開いたときと離れたときに更新して
いた。これには 2 つの誤りがあった。

- lazycc で自分がコメントや承認をすると `lastActivityDate` が動き、CLI から行った
  ときは PR が未読になった。
- 画面を開いている間に他人が書いたコメントは画面に出ていないのに、離れたときに
  既読になった。

`lastActivityDate` だけを見る規則では、両方を同時に満たせない。そこで次のように
変えた。

- 保存するのは、画面に読み込んだ PR の `lastActivityDate` の値にする。離れるときは
  更新しない。手元の時計と CodeCommit の時計のずれにも左右されなくなる。
- lazycc 自身の書き込みのあとは、`GetPullRequest` で読み直した `lastActivityDate`
  まで既読にする。ただし書き込みの直前の `lastActivityDate` が既読の位置より新しい
  とき（未読の他人の操作があるとき）は既読にしない。そうしないと、画面を開いている
  間に届いた他人のコメントが、自分のコメント 1 つで既読になる。TUI はこのために
  書き込みの前にも `GetPullRequest` を 1 回呼ぶ（下書きの投稿は、投稿先の tip を
  知るために読んだ PR の値を使う）。CLI は書き込みの前に PR を読んでいるので、その値を
  使う。対象は TUI と CLI のコメント（返信、編集、削除を含む）、承認と取り消し、下書きの
  投稿、`pr edit` によるタイトルと説明の変更、クローズ。マージと reopen は対象にしない。
  マージした PR はホームから消え、reopen は新しい PR 番号になるため。クローズした PR も
  ホームから消えるが、reopen で既読を新しい PR に引き継ぐときに、自分のクローズで未読に
  見えないよう印を付ける（#131）。直前の読み込みと直後の読み直しのあいだの他人の操作は既読に
  なるが、その隙間は呼び出し 2 回の間だけなので受け入れる。
- 読み直しの失敗は、未読の印が残るだけなので操作の失敗にしない。
- reopen は新しい PR 番号で PR を作るので、既読の印は閉じた PR から新しい PR に移す
  （#131）。閉じた PR に未読がなければ新しい PR の `lastActivityDate` まで既読にし、
  あれば閉じた PR の既読の位置をそのまま新しい PR に付けて未読のままにする。閉じた PR
  の印は消す。
- 以前の版が書いた閲覧時刻はそのまま読む。保存は値が進むときだけ書くので、
  既読の位置が戻ることはない。
