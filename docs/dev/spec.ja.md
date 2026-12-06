# review-codecommit 後継クライアント 仕様書

2026-11-15 · watany

> 元は claude.ai 上の仕様書ドキュメント（https://claude.ai/artifact/6vXwWFvrA1ACid3FsUJxph ）。リポジトリに取り込んだ時点から、このファイルを正とする。画面遷移図は取り込めなかったため、文章の説明だけを残している。未決事項の結論は末尾の「決定事項」と `docs/adr/` にある。

## 背景と目的

レビュー以外の用事でも開く「CodeCommit の日常クライアント」に作り直し、コンソールを開く回数を減らす。

現行の review-codecommit (https://github.com/watany-dev/review-codecommit) はレビュー機能(diff、インラインコメント、承認、マージ)が揃っている。しかし入口が「リポジトリ選択 → PR 一覧」の1本しかなく、PR 作成、コード閲覧、ブランチ確認のたびにコンソールを開いている。

新クライアントは次の3点を満たす。
- PR 作成、ブランチ確認、コード閲覧がターミナル内で完結する。
- gh のようにサブコマンドで呼べて、引数なしでは lazygit のような TUI が開く。
- CloudShell でそのまま動くコンパクトさを保つ。

## 設計原則

git が知らないことだけを扱い、git でできることは git に任せる。
- CodeCommit 固有の情報を対象にする。 PR、承認、コメント、リポジトリ横断の状況、clone していないリモートの中身を扱う。
- git を再実装しない。 push、fetch、checkout、diff、log は内部で git コマンドを呼ぶ。
- clone の有無で振る舞いを変える。 clone 内では git を優先し、clone 外では API にフォールバックする。
- 全機能にコマンドの入口を持たせる。 TUI でできる操作はサブコマンドでも呼べて、--json で機械可読にする。
- 小さく保つ。 依存を増やさず、CloudShell で追加セットアップなしに起動できる。

## スコープ

対象は PR 作成、ブランチ確認、コード閲覧、横断の受信箱、レビューの5機能に絞る。後から、リポジトリ内のファイルで持つ issue を足した(ADR 0011)。

### やること
| 機能 | 内容 | git との分担 |
|---|---|---|
| PR 作成 | 現在のブランチから PR を作る | push とコミット一覧の取得は git |
| ブランチ×PR 対応表 | どのブランチに PR があるかを一覧する | ahead/behind と最終コミットは git |
| ホーム(受信箱) | 承認待ちと自分の PR をリポジトリ横断で出す | git は使わない |
| clone なしブラウズ | リモートのツリーとファイルを読む | clone 内ではエディタに任せる |
| レビュー | 現行機能を引き継ぐ | clone 内の diff は git |
| checkout と clone の補助 | PR ID やリポジトリ名から git を呼ぶ | 実処理はすべて git |
| issue | 専用ブランチの issue/ にファイルで issue とコメントを持つ | git は使わない(API で読み書き) |

### やらないこと
| 項目 | 代わりの手段 |
|---|---|
| ステージング、コミット、rebase | git、lazygit |
| コミットログ、タグ、任意 ref の比較 | git log、git diff |
| blame、全文検索、ファイル履歴 | clone して git とエディタ |
| Release | CodeCommit に存在しない |
| 承認ルールテンプレート、トリガーなどのリポジトリ設定 | コンソール、IaC |

## コマンド体系

サブコマンドは gh に合わせた「名詞 動詞」形式にし、引数なしで TUI を開く。コマンド名は lazycc、npm パッケージ名は lazycodecommit とする(ADR 0001)。
| コマンド | 動作 | clone 外での利用 |
|---|---|---|
| lazycc | ホーム(受信箱)の TUI を開く | 可 |
| lazycc status | ホームと同じ内容をテキストで出す | 可 |
| lazycc pr create | 現在のブランチから PR を作る | --repo と --head の指定で可 |
| lazycc pr list | PR 一覧を出す。--state open\|closed(既定 open)、-L, --limit(既定 30)。-L N は作成が新しい N 件を、最終更新の新しい順に並べて出す(gh pr list と同じく作成順で絞る) | 可 |
| lazycc pr view [id] | PR を開く。ID 省略時は現在のブランチの PR。--comments でコメントのスレッドをコメント ID 付きで出す(端末でも TUI を開かずに出す) | ID 指定で可 |
| lazycc pr diff [id] | PR の変更を unified diff で出す。範囲はレビュー画面と同じくマージベースからソースコミットまで。clone 内でコミットが手元にあれば git diff の出力をそのまま、なければ GetDifferences と GetBlob から git と同じ形式で組み立てる。端末でも TUI を開かない。標準出力が端末でなければ diff をそのまま出し、git apply に渡せる。端末では制御文字を見える形にし、CR も ^M で示す(改行コードだけの変更が見える)。ファイルの中身は文字コードを問わずバイトのまま扱う。--json は PR と diff 全文を出す。JSON は文字列なので、UTF-8 でないバイトはそこでは U+FFFD になる | ID 指定で可 |
| lazycc pr status | 現在のブランチの PR の承認とコンフリクトの状況を出す。PR がなければその旨を出して終了コード 0 | 不可 |
| lazycc pr checkout <id> | PR のソースブランチを fetch して切り替える | 不可 |
| lazycc pr comment [id] | PR にコメントする。本文は -b、-F、端末ではエディタ。閉じた PR にもコメントできる。--path と --line で行にコメントする(既定は変更後の行、--before で変更前の行)。--reply-to で返信、--edit で編集(エディタは元の本文から始める)、--delete で削除する。削除は端末では確認し、--yes で確認を省く | ID 指定で可 |
| lazycc pr drafts [id] | レビュー画面で保存したコメントの下書きを一覧する。--submit で S と同じく投稿する | ID 指定で可 |
| lazycc pr approve [id] | 承認する。--revoke で取り消す | ID 指定で可 |
| lazycc pr override [id] | 満たされていない承認ルールを override する。--revoke で取り消す。満たされていないルールがなければ断る。すでにその状態なら何もせず終了コード 0(ADR 0012) | ID 指定で可 |
| lazycc pr merge [id] | マージする。方式は --ff、--squash、--three-way のどれか1つで指定する。省略したときは設定の pr.mergeOption を使い、それもなければエラーにする。読んだ後にソースブランチが進んでいたら拒否する | ID 指定で可 |
| lazycc pr close [id] | マージせずに閉じる | ID 指定で可 |
| lazycc pr reopen <id> | 閉じた PR のブランチ、タイトル、説明で新しい PR を作る(PR の再オープンの節) | 可 |
| lazycc pr edit [id] | タイトルと説明を変える。-t でタイトル、-b か -F で説明を指定し、指定しなかった方はそのまま。どれもなければ端末ではエディタで両方を開く(1行目がタイトル、空行の後が説明)。変わった項目だけ UpdatePullRequestTitle、UpdatePullRequestDescription を呼ぶ。何も変わらなければ API を呼ばずにその旨を出して終了コード 0。空の説明は説明を消す | ID 指定で可 |
| lazycc issue list | issue 一覧を出す。--state open\|closed\|all(既定 open)、-L(既定 30)。番号の新しい順 | 可 |
| lazycc issue view <n> | issue とコメントを出す | 可 |
| lazycc issue create | issue を作る。-t、-b / -F、-l(複数可)。端末で -t がなければエディタの1行目をタイトルにする | 可 |
| lazycc issue comment <n> | issue にコメントする。-b、-F、端末ではエディタ | 可 |
| lazycc issue close <n> / reopen <n> | 閉じる、開き直す。既にその状態なら何もしない | 可 |
| lazycc branch | ブランチ×PR 対応表を開く | 可 |
| lazycc branch delete <name> | CodeCommit 上のブランチを削除する(確認あり、--yes で省く)。ブランチ表の d と同じ条件で断る | 可 |
| lazycc browse [repo] | clone なしでコードを読む | 可 |
| lazycc clone <repo> | リポジトリ名から URL を解決して git clone する | 可 |
| lazycc completion <shell> | bash、zsh、fish の補完スクリプトを出す | 可 |

### 共通フラグ
| フラグ | 意味 |
|---|---|
| -R, --repo <name> | 対象リポジトリを明示する |
| --profile <name> | AWS プロファイルを指定する |
| --region <region> | リージョンを指定する |
| --json | JSON で出力する |

### 出力と終了コード
- 端末(TTY)では TUI または色付きテキストを出す。
- パイプ先や --json 指定時は TUI を開かず、テキストか JSON を出す。
- 引数なしの lazycc は、パイプ先や --json 指定時は lazycc status と同じ内容を出す。
- lazycc <コマンド> --help はそのコマンドの使い方と共通フラグを出す。
- 終了コードは 0 が成功、1 が実行時エラー、2 が引数の誤り。
- 読み手が途中でパイプを閉じたとき(lazycc pr list | head -1 など)は、何も出さずに終了コード 0 で終わる。
- pr comment、approve、merge、close、edit の ID 省略時は、pr view と同じく現在のブランチの PR を対象にする。approve、merge、close、edit はマージ済みや閉じた PR には API を呼ばずに終了コード 1 で断る。
- 現在のブランチをソースとする OPEN な PR が複数ある(ベースが違う PR など)とき、ID を省略した pr view、status、comment、approve、merge、close、edit、override はどれも選ばず、何も書き込まずに引数の誤り(終了コード 2)で断る。メッセージには候補の ID とベースを並べ、ID の指定を促す。--json では {"ambiguous": true, "pullRequests": [...]}(要素は pr view --json の PR と同じ形、CI 結果なし)を標準出力にも出す。最近動いた方を選ぶと、別の PR へのコメント 1 つで書き込み先が変わるため。
- pr comment の --reply-to、--edit、--delete に渡すコメント ID は、対象の PR のコメントでなければ書き込まずに終了コード 1 で断る。別の PR の ID を貼り間違えても、その PR に書き込まないため。ID は pr view --comments で出す。
- 確認を出す操作(pr comment --delete、branch delete)は、端末でなければ --yes がないと API を呼ばずに終了コード 2 で断る。
- pr drafts --submit は、途中で拒否されて止まったときと、行がずれた下書きを残したときに終了コード 1 で終わる。残った下書きは TUI の下書き一覧(D)で直す。
- pr edit は、空のタイトル(-t "" は引数の誤り、エディタでは中止)と、pr create と同じ上限(タイトル 150 文字、説明 10240 文字)を超えるものを API を呼ぶ前に断る。非 TTY で -t、-b、-F のどれもなければ引数の誤り(終了コード 2)。変わったかどうかは、前後の空白を除き改行を LF にそろえた上で比べる(CRLF で書かれた説明をエディタで開いて閉じただけで更新しないため)。タイトルの更新が通って説明の更新が失敗したときは、タイトルだけ変わったことを標準エラーに出してから失敗を返す。

### リポジトリの推定

対象リポジトリは次の順で決める。
- --repo の指定。
- カレントディレクトリの git remote origin の URL。
- どちらもなければ、TUI ではリポジトリ選択を開き、非 TTY ではエラーにする。

remote URL は次の3形式を解釈し、リージョンとプロファイルも取り出す。
| 形式 | 例 |
|---|---|
| HTTPS | https://git-codecommit.ap-northeast-1.amazonaws.com/v1/repos/my-repo |
| SSH | ssh://git-codecommit.ap-northeast-1.amazonaws.com/v1/repos/my-repo |
| git-remote-codecommit | codecommit::ap-northeast-1://profile@my-repo |

--repo や --region が origin と別のリポジトリ(名前かリージョンが違う)を指すときは、clone 外として扱う。同じ名前でもリージョンが違えば別のリポジトリなので、origin への push やローカルのコミットからの下書きは行わない。

## PR 作成

lazycc pr create は、clone 内なら引数なしで push から PR 作成まで終える。

### 手順
- 現在のブランチを取得する。detached HEAD ならエラーにする。
- ベースブランチを決める。--base がなければリポジトリのデフォルトブランチを使う。
- 同じソースとベースの OPEN な PR が既にあれば、その PR を表示して終了する。
- git log <base>..HEAD からタイトルと本文の下書きを作る。
- コミットが1件なら、件名をタイトルに、コミット本文を PR 本文にする。
- 複数件なら、ブランチ名を整形してタイトルにし、コミット件名を箇条書きで本文に入れる。
- テンプレートファイルがあれば本文の末尾に差し込む。
- $EDITOR で下書きを開く。1行目がタイトル、空行の後が本文。タイトルが空なら中止する。
- タイトルが 150 文字、本文が 10240 文字(CreatePullRequest の上限)を超えるなら、push の前にエラーにする。--fill で長いコミット件名がそのままタイトルになり、push だけ済んで PR ができないことを防ぐため。
- origin に同名のブランチがないか、origin/<branch> にないコミットがあれば、確認のうえ git push -u origin <branch> を実行する。upstream ではなく origin/<branch> と比べるのは、PR のソースが同名のリモートブランチだから。エディタの後に置くのは、エディタで中止したときに何も push しないため。
- CreatePullRequest を呼ぶ。SDK の再試行で二重作成しないよう clientRequestToken を付ける。
- PR ID、タイトル、コンソール URL を出力する。

TUI のブランチ表から作成した場合は、作成後にそのままレビュー画面を開く。

### フラグ
| フラグ | 意味 |
|---|---|
| -B, --base <branch> | ベースブランチを指定する |
| -H, --head <branch> | ソースブランチを指定する。clone 外では必須 |
| -t, --title <text> | タイトルを指定する |
| -b, --body <text> | 本文を指定する |
| -F, --body-file <path> | 本文をファイルから読む |
| --fill | 下書きをそのまま使い、エディタを開かない |
| --push | 確認なしで push する |
| --no-push | push が必要なら失敗させる |
| --dry-run | push と CreatePullRequest を行わず、作成内容だけ表示する。ベースの解決と既存 PR の確認のための参照系 API は呼ぶ |

--title と --body の両方を指定した場合もエディタを開かない。非 TTY でエディタが必要になる指定(--fill も --title と --body の組もない)は、引数の誤り(終了コード 2)にする。

--json 指定時、作成した PR は pr view --json と同じ形で出す。既存 PR があるときは同じ形に "existing": true を足して標準出力に出し、終了コード 1 で終わる。

### エラー時の挙動
| 状況 | 挙動 |
|---|---|
| 現在のブランチがベースと同じ | エラーにし、作業ブランチへの切り替えを促す |
| ベースとの差分コミットが 0 件 | エラーにする |
| 同じ組み合わせの OPEN な PR がある | 既存 PR の ID と URL を表示し、終了コード 1 で終わる |
| push に失敗した | git のエラーをそのまま表示して中止する |
| 非 TTY で push が必要だが --push がない | エラーにする |
| 認証情報が期限切れ | aws sso login などの再認証を案内する |

### 補足
- テンプレートの既定パスは .codecommit/pull_request_template.md。設定で変更できる。
- clone 外では push とコミットからの下書きを行わず、タイトルの初期値はブランチ名にする。ソースブランチがリモートにあることは GetBranch で確かめる。
- clientRequestToken は実行ごとに新しく作る。再実行での二重作成は既存 PR の確認で防ぐ。内容から作ると、その後に閉じた PR が返ってきてしまう。
- clone 内では、ベースとの差分を origin/<base> から取る。なければローカルの <base>、どちらもなければ git fetch を案内する。
- コンソール URL は https://<region>.console.aws.amazon.com/codesuite/codecommit/repositories/<repo>/pull-requests/<id>/details?region=<region> の形式で組み立てる。GovCloud（us-gov-*）は地域ごとのホストがないため https://console.amazonaws-us-gov.com/… とし、リージョンは ?region= で指定する。

## PR の再オープン

CodeCommit は閉じた PR を OPEN に戻せない(UpdatePullRequestStatus は CLOSED から OPEN への変更を InvalidPullRequestStatusUpdateException で拒み、コンソールにも操作がない)。そこで lazycc pr reopen <id> とレビュー画面の x は、閉じた PR と同じソースブランチ、宛先ブランチ、タイトル、説明で新しい PR を作る。説明の末尾には「Reopened from #<id>.」を足す。足すと 10,240 文字を超えるときは元の説明のままにする。コメント、承認、PR に直接足した承認ルールは引き継がない(承認ルールテンプレートは新しい PR にも CodeCommit が付ける)。

| 状況 | 挙動 |
|---|---|
| PR が開いている | 「already open」で終了コード 1 |
| PR がマージ済み | 再オープンできない旨を出して終了コード 1 |
| 同じソースと宛先の OPEN な PR がある | 作らずに既存 PR の ID と URL を出し、終了コード 1(pr create と同じ) |
| ソースか宛先のブランチがもうない | ブランチ名を出し、push し直すよう促して終了コード 1 |

- ID は省略できない。現在のブランチから探すのは OPEN な PR だけで、閉じた PR を推定すると別の PR を作り直しかねないため。
- 出力は新しい PR の ID と URL。--json は pr view --json の形に reopenedFrom(元の ID)を足す。
- レビュー画面では、閉じた PR の上の x が確認のあとで新しい PR を作り、その PR を開く。マージ済みの PR では x は何もしない。キーの行も x reopen、x close、なしを切り替える。

### 下書きと既読の引き継ぎ

下書き(drafts.json)と既読(seen.json)は PR ID ごとに持つので、新しい ID の PR を作る reopen はこれを引き継ぐ。引き継がないと、閉じた PR の下書きは画面に出なくなり、どこからも消せないまま残る。

- 新しい PR を作ったら、閉じた PR の下書きを新しい PR に移し、閉じた PR からは消す。新しい PR の画面で D から見え、S や pr drafts --submit で投稿できる。インライン下書きの位置は投稿のときにいつもどおり確かめる(行がずれていれば投稿から外す)。
- 返信の下書きは、返信先のコメントが閉じた PR にあり新しい PR にはないので、返信先の作者と抜粋を引用した一般コメントに変える(`> <作者> on #<元の ID>: <抜粋>` の行、空行、本文)。そのまま返信として投稿すると、閉じた PR のコメントに付いてしまう。
- 閉じた PR に送った記録(送信中、投稿されたか不明、拒否)は捨て、トークンを作り直す。閉じた PR に届いたコメントは新しい PR にはないため、新しい PR にあらためて投稿する。「行がずれた」の印は残す。
- この版で読めない下書き(別の版の lazycc が書いたもの)は移さず、閉じた PR の下に残す。
- 移したら、件数と一般コメントに変えた返信の件数を伝える。CLI は標準エラーに「lazycc: Moved 2 drafts from #5 to #8. …」の行を出し(--json でも同じ)、TUI は新しい PR のヘッダに同じ文を出す。移せなかった(drafts.json に書けないなど)ときも reopen は成功として扱い、下書きが閉じた PR に残った旨を同じ場所に出す。新しい PR に移したあと閉じた PR から消すのに失敗したときは、移したことに加えて閉じた PR にも写しが残っている旨を伝える(「A copy is still on #5: delete it there.」)。
- 既読は新しい PR に移す。閉じた PR に未読がなければ(既読の位置がその lastActivityDate に追いついていれば)新しい PR をその lastActivityDate まで既読にし、未読があれば閉じた PR の既読の位置を新しい PR に付けて未読のままにする。閉じた PR の既読の印は消す。閉じた PR を一度も開いていなければ何もしない。自分のクローズで未読に見えないよう、クローズは既読を更新する書き込みとして扱う(未読の節)。TUI では新しい PR を開くので、開いた時点で既読になる。
- 同じソースと宛先の OPEN な PR が既にあって作らなかったときも、下書きはその PR に移し(その PR の下書きのあとに足す)、そう伝える。同じブランチの変更へのコメントなので、閉じた PR に置いたままにするよりその PR で投稿できるほうがよい。既読はその PR の履歴があるので移さない。終了コードは 1 のまま、TUI でも「already open」の表示に移した旨を足す。

## ブランチ×PR 対応表

lazycc branch は、各ブランチに PR があるか、消してよいかを1画面で示す。

### 表示項目
| 列 | 内容 | 取得元 |
|---|---|---|
| ブランチ名 | デフォルトブランチには印を付ける | ListBranches、GetRepository |
| 状態 | PR あり、マージ済み、PR なしのいずれか | PR 情報から判定 |
| PR | ID、タイトル、承認ルールの充足。デフォルト以外のブランチが OPEN の PR の行き先なら、その PR 番号も示す | GetPullRequest、EvaluatePullRequestApprovalRules |
| ahead/behind | デフォルトブランチとの差 | git rev-list --left-right --count(clone 内のみ) |
| 最終コミット | 日時と作者 | git for-each-ref(clone 内のみ) |

ブランチの一覧は clone 内でも ListBranches で取る。clone 内では、リモート追跡ブランチがあるブランチはその先端と最終コミットを使う。--depth や --single-branch の clone のように追跡していないブランチは、先端を GetBranch で取り、ahead/behind と最終コミットは空にする。R で git fetch origin と PR 情報の再取得を行う。

### 状態の判定
| 状態 | 条件 |
|---|---|
| PR あり | そのブランチをソースとする OPEN の PR がある |
| マージ済み | OPEN の PR がなく、マージされた PR のソースコミットがブランチ先端と一致する |
| PR なし | 上記以外 |

- マージ済みの判定は PR 情報で行う。squash マージは git branch --merged で検出できないため。
- CLOSED の PR は直近 100 件まで調べる(設定で変更可)。
- マージ後にコミットが積まれたブランチは「PR なし」に戻る。

### 操作
| キー | 動作 |
|---|---|
| Enter | PR ありの行でレビュー画面を開く |
| o / n | PR なしの行で PR 作成に進む |
| d | リモートブランチを削除する(確認あり) |
| Space | そのブランチに切り替える(clone 内のみ、git switch を呼ぶ) |
| / | ブランチ名で絞り込む |

- 削除は DeleteBranch API で行い、ローカルブランチには触れない。
- デフォルトブランチと、OPEN の PR のソースか行き先になっているブランチと、issue を置くブランチ(issues.branch、既定 issues)は削除できない。PR で断るときは PR 番号を示す。issue のブランチは消すと issue がすべてなくなるので、確認ではなく断り、消すなら git push origin --delete で行うよう案内する。
- 削除の直前にブランチ先端と OPEN の PR を読み直す。表を読んだ後に先端が動いていたり PR が開かれていたりしたら、削除せずに再読み込みを促す。見ていないコミットや、PR のソース・行き先を消さないため。
- lazycc branch delete <name> は同じ条件で断る。確認の文に先端のコミットを出し、答えた後に先端と OPEN の PR を読み直して、先端が動いていたり PR が開かれていたりしたら削除しない。
- 非 TTY や --json 指定時は、同じ表をテキストか JSON で出す。

## ホーム(受信箱)

引数なしの lazycc は、監視対象リポジトリを横断して「自分が動くべき PR」を先頭に出す。

### 区分
| 区分 | 条件 | 表示項目 |
|---|---|---|
| 承認待ち | 他人が作った OPEN の PR で、自分がまだ承認していない | リポジトリ、ID、タイトル、作成者、最終更新 |
| 自分の PR | 自分が作った OPEN の PR | リポジトリ、ID、タイトル、承認ルールの充足、コンフリクト有無、最終更新 |

- 「自分」は sts:GetCallerIdentity の ARN で判定し、PR の作成者 ARN や承認者 ARN と照合する。
- CodeCommit にはレビュアー指名がないため、承認待ちは上の簡易条件で代用する(未決事項)。

### 未読
- CodeCommit には通知も未読もないため、PR ごとにどこまで読んだかを、その時点の PR の lastActivityDate の値でローカルに保存する。
- PR の lastActivityDate が保存した値より新しければ、未読の印を付ける。
- レビュー画面を開いた時点で、読み込んだ PR の lastActivityDate まで既読にする。いまの時刻は使わない。画面を離れるときには既読にしない。開いている間に他人が書いたものは画面に出ていないため。画面の中で PR を読み直したときは、読み直した値まで既読にする。
- lazycc 自身の書き込み(TUI のコメント、返信、コメントの編集と削除、承認と取り消し、下書きの投稿、クローズ。CLI の pr comment(--reply-to、--edit、--delete を含む)、pr approve、pr drafts --submit、タイトルか説明を変えた pr edit、pr close)のあとは、PR を読み直し、その lastActivityDate まで既読にする。自分の操作で未読にしないため。
- ただし書き込みの直前の lastActivityDate が既読の位置より新しいとき(TUI では画面に読み込んだあと、CLI では最後に読んだあとに、他人の操作があったとき)は既読にしない。lastActivityDate だけでは自分の操作と他人の操作を見分けられないため、他人の操作を既読にしないほうを選ぶ。この判定のため、TUI は書き込みの前にも PR を読む。CLI もエディタや確認を挟む書き込み(pr comment、pr edit)では、エディタや確認のあと書き込みの直前に PR を読み直す。エディタを開いている間に他人が書いたものを既読にしないため。この読み込みに失敗したら、書き込みは行い、既読にはしない。
- 下書きの投稿が途中で失敗したとき(下書きの保存に失敗したときなど)も、1 件でも投稿した可能性があれば同じ規則で既読を更新する。
- 読み直しに失敗したら既読にしない。操作は成功として扱い、未読の印が残るだけにする。
- 書き込みの直前の読み込みと直後の読み直しのあいだに他人が書いたものは既読になる。この隙間は受け入れる。
- 何も投稿しなかった pr drafts --submit と、何も変えなかった pr edit は書き込みではないので、読み直さない。
- マージのあとは既読を更新しない。PR がホームから消えるため。クローズした PR もホームから消えるが、reopen が既読を新しい PR に引き継ぐので更新する。reopen は閉じた PR の既読を新しい PR に移す(PR の再オープンの節)。

### 監視対象
- 設定ファイルの repos に列挙したリポジトリを対象にする。
- 未設定なら、clone 内ではそのリポジトリだけを対象にし、clone 外ではリポジトリ選択を開く。
- リポジトリ選択画面の w で、監視対象への追加と解除ができる。
- w は今の監視対象を起点に repos を書き換える。未設定の clone 内では clone のリポジトリを含めて保存するので、追加で今見ているリポジトリが消えることはない。追加したものを解除すると clone のリポジトリだけの repos が残る(未設定には戻さない)。未設定の clone 内で clone のリポジトリを解除しても、未設定のままなので監視対象に残る。

### 取得とキャッシュ
- ListPullRequests は ID しか返さないため、GetPullRequest を並列(既定 8)で呼ぶ。
- 前回の結果をディスクにキャッシュし、起動直後はキャッシュを表示して裏で更新する。
- 承認状態、承認ルールの評価、コンフリクト確認は PR ごとに追加の呼び出しが要るため、一覧表示後に遅延取得する。
- lazycc status は同じ内容をテキストで出し、--json に対応する。

## clone なしブラウズ

lazycc browse は、clone していないリポジトリのツリーとファイルを API だけで読む。主な用途は CloudShell と、手元にないリポジトリの確認。

### 範囲
| 機能 | 内容 | API |
|---|---|---|
| ツリー表示 | フォルダを開いた時点で、その階層だけ取得する | GetFolder |
| ファイル表示 | 行番号つきで表示する。バイナリは表示しない | GetFile |
| ref 切り替え | ブランチ一覧から選ぶか、コミット ID(40 桁。CodeCommit は短縮形を受けない)を入力する | ListBranches |
| 絞り込み | 開いているフォルダ内を名前で絞る | なし(取得済みの結果を使う) |
| URL 表示 | 開いている場所のコンソール URL を出す | なし |

### 起動
- lazycc browse は、clone 内ではそのリポジトリを、clone 外ではリポジトリ選択を開く。
- lazycc browse my-repo --ref develop --path src/ で開始位置を指定できる。
- --ref を省略すると既定ブランチを開く。--path が `/` で終わるときはフォルダとしてだけ探し、そうでなければフォルダがなければ同名のファイルを開く。
- 端末でないときと --json のときは TUI を開かない。フォルダなら `ls -F` と同じ形の一覧を、ファイルなら中身を標準出力に出す（制御文字は他の出力と同じくキャレット表記になる）。バイナリと API のサイズ上限を超えるファイルは出さず、理由とコンソール URL を出して終了コード 1 にする。--json では binary か tooLarge を立て、content を null にして終了コード 0 にする。

### 作らないもの
- blame、ファイル履歴、全文検索は作らない。必要なら lazycc clone で手元に落とす。
- API のサイズ上限を超えるファイルは表示せず、clone を案内する。
- git タグの一覧を返す API がないため、ref の選択肢にタグは出さない。
- clone 内でも動くが、表示するのはリモートの状態。作業ツリーの閲覧はエディタに任せる。

## レビュー画面

現行 review-codecommit のレビュー機能とキーバインドをそのまま引き継ぎ、入口と diff の取得元だけを変える。

### 引き継ぐ機能
- 行番号つきの色分け unified diff と、コミット単位の表示切り替え。
- コメントの閲覧、投稿、インラインコメント、返信、編集、削除、折りたたみ、リアクション。
- 承認と取り消し、承認ルール評価の表示。
- O で承認ルールの override と取り消し。確認では満たされていないルールの名前を出す。override 済みなら Rules 行に誰が override したかを出す(ADR 0012)。
- マージ(Fast-forward、Squash、Three-way)、コンフリクト検出、クローズ。
- アクティビティのタイムライン。

### 変更点
| 項目 | 現行 | 新 |
|---|---|---|
| 入口 | リポジトリ選択 → PR 一覧 | ホーム、ブランチ表、lazycc pr view、PR 作成直後 |
| diff の取得 | API | clone 内は git、clone 外は API |
| 既読管理 | なし | 開いた時点で、表示した PR の lastActivityDate まで既読にする |
| PR 一覧画面 | 起動時の主画面 | lazycc pr list とリポジトリ選択から開く副画面 |
| リアクションの取得 | 全コメントに GetCommentReactions、リアクションのたびに全件読み直す | コメントの reactionCounts が 1 以上のもの（フィールドがなければ読む）だけ。リアクションしたあとはそのコメントだけ読み直す |

### clone 内の diff
- ソースとベースのコミットがローカルになければ git fetch origin <source> <destination> を実行する。
- git diff <mergeBase>..<sourceCommit> の出力を表示に使う。
- fetch に失敗した場合は API にフォールバックする。

インラインコメントの位置は、取得元にかかわらず CodeCommit の filePath、filePosition、relativeFileVersion(BEFORE / AFTER)に対応させる。

ファイル全体へのコメント(コンソールでファイル名の横から書くもの。API では filePosition がない)は、diff ではファイル名の直下に、CLI ではファイル名だけ(`:行番号` なし、`--json` では `line: null`)で出す。filePosition がないことは API リファレンスに基づく判断で、実機では realcheck の `comments.file-level` で確かめる。

コメントは PR ID だけで全リビジョンの分を取る。今の先端の組で絞ると、push より前のコメントが返らない(2026-11-18 に実機で確認)。いまのソースの先端より前に書かれたインラインコメントは、行番号が今の diff の別の行を指しうるので diff には置かず、一般コメントの後の「Earlier revisions」欄に、ファイル名と行番号(変更前側なら `(old)`。ファイル全体へのコメントはファイル名だけ)を添えて並べる。

### 行の diff に出ない変更
取得元にかかわらず同じに扱う。
- 改行は CRLF を LF にそろえてから比べる。行番号とインラインコメントの位置はそろえた後の行で数える(CRLF でも 1 行は 1 行)。改行だけが変わると変わった行がなくなるため、両側に改行があって改行の種類が変わったファイルは、ファイル名の下に `(line endings changed: CRLF → LF)` の 1 行を出す(種類は LF、CRLF、mixed)。両側とも mixed で行の中身が同じなら `(line endings changed)` と出す。行の中身も変わっていれば、この行の下に diff を続ける。単独の CR は改行として扱わず ^M と出す。
- バイナリ(先頭 8000 バイトに NUL がある。ファイル表示と同じ判定)は diff を出さず、ファイル名の下に `(binary file, 1200 bytes)` の 1 行だけを出す。変更なら `(binary file, 1200 bytes → 1350 bytes)`、テキストとの間で変わったなら `(binary file, text → 1200 bytes)` のように片側を text と書く。この行にはインラインコメントを付けられない。ほかで付いたインラインコメントは、この行の下にまとめて出す。blob が同じ(名前やモードだけの変更)ならサイズは 1 つだけ出す。
- 1 MB を超えるテキストは中身の代わりに `[File too large to display]` を出す。

### コメントの下書き

コメントを溜めてまとめて投稿できる。詳細と根拠は [ADR 0009](../adr/0009-comment-drafts.md)。

- CodeCommit にはまとめて提出する API がないため、下書きを作った順に PostCommentForPullRequest と PostCommentReply で 1 件ずつ投稿する。他人には 1 件ずつ届く。
- c / C / R の入力欄で Enter は即時投稿、Tab は下書きとして保存する。
- 先打ちや IME の確定と同時に押した Enter / Tab も、1 キーずつ打ったときと同じに扱う。貼り付けは端末の bracketed paste で見分け、改行は空白にして入力欄に入れる。bracketed paste に対応しない端末では貼り付けも 1 キーずつ届くので、改行のところで投稿される(#137)。
- 入力欄は 10240 文字（JS の文字列長、UTF-16 単位）まで。貼り付けが上限を超えたら入る分だけ残し、切ったことを表示する。CodeCommit が何で数えるかは realcheck の comment.limit で確かめる(#99)。
- 入力欄は端末の幅で折り返し、カーソルのある行を含む 5 行までを見せる。長いコメントでも画面が端末の行数を超えない。
- D で下書きの一覧を開く。Enter で該当行に移る、e で編集、d で破棄(確認あり)、S でまとめて投稿(確認あり)。
- lazycc pr drafts は同じ下書きを一覧し、--submit で S と同じ手順で投稿する。--submit 自体が明示の指示なので確認は出さない。編集と破棄は TUI だけで行う。
- 下書きごとに clientRequestToken を持ち、内容・コミット・位置・返信先が変わらない限り同じトークンで送る。再試行で二重に投稿しない。
- 成功した下書きはその場で消す。最初の失敗で止め、残りは下書きのまま残す。応答が来ず届いたか不明な下書きは、再試行するまで編集できない。
- 投稿の直前に PR を読み直す。先端が進んでいたら、インライン下書きのうち記録した行の文字列が同じ行にないものを「行がずれた」として投稿から外す。一般コメントと返信は新しい先端に投稿する。

## CI 結果の表示

PR のソースコミットに対する CodeBuild と CodePipeline の結果を出す。設定で見る先を指定したリポジトリだけが対象で、指定がなければ CodeBuild と CodePipeline の API を呼ばない(ADR 0010)。

### 結び付け方
- 設定の ci にリポジトリごとの CodeBuild プロジェクト名と CodePipeline のパイプライン名を書く。
- 各プロジェクトとパイプラインの直近 20 件の実行から、ソースコミットが PR の sourceCommit と一致する最新の1件を出す。CodeBuild は resolvedSourceVersion、CodePipeline は sourceRevisions の revisionId で比べる。
- リージョンと認証情報は CodeCommit と同じものを使う。

### 表示する場所
| 場所 | 表示 |
|---|---|
| pr view、pr status | 実行ごとの状態、名前、開始時刻、コンソール URL |
| レビュー画面 | ヘッダーに全体の状態、詳細に実行ごとの行 |
| ホームの「自分の PR」、lazycc status | 全体の状態を1列 |

- 状態は pass、fail、pending、cancel、none(一致する実行がない)、error(取得に失敗)にまとめ、元の状態も残す。
- 承認状態と同じく遅延取得し、取得に失敗しても PR の表示は止めない。失敗は error として理由を出す。
- --json の形は ADR 0010 のとおり。設定がないリポジトリでは "checks": null にする。

## issue

CodeCommit に issue はないので、リポジトリの専用ブランチ(既定 issues、設定 issues.branch)の issue/ にファイルで持つ。clone せず API(GetFolder、GetFile、CreateCommit)だけで読み書きする。詳細と根拠は [ADR 0011](../adr/0011-issues-in-repository.md)。

### 形式
- 1 issue 1 フォルダ。issue/<番号>/issue.md に front matter(title、state、author、created、closed、labels)と本文、コメントは issue/<番号>/comments/<UTC 時刻>-<6 桁の 16 進>.md に 1 件 1 ファイル。
- front matter は key: value の行だけを読む。値は 1 行で、知らないキーは書き直しても残す。
- 読めない issue.md(front matter や title がない)は一覧から落とさず、パスと理由を出す。

### 書き込み
- 番号は issue/ の下の数字のフォルダの最大値 + 1。
- 読んだ先端を親に CreateCommit し、先に誰かが書いていたら(ParentCommitIdOutdatedException)読み直して 3 回まで試す。同時に作っても番号はぶつからず、同時の書き込みを上書きしない。SDK の送り直しで自分のコミットが既にあれば(前回試した番号の issue.md が自分の書こうとした内容と一字一句同じ、同じパスのコメントがある)、書かずに終える。同じ人が同じ時刻に別の issue を作っても、内容が違えばどちらも書く。
- ブランチがなければ、issue create のときだけ既定ブランチの先端から作る。ないあいだ、読む操作は issue なし、番号を指す操作は「その issue はない」として扱う。空のリポジトリでは書かない(issue のブランチが既定ブランチになるため)。

## 画面遷移とキーバインド

トップレベルはホーム、ブランチ表、ブラウズの3ビューで、レビュー画面はホームとブランチ表から降りる先にある。

ブランチ表からは、PR のある行は直接レビューへ、PR のない行は PR 作成を経てレビューへ進む。

### 全画面共通
| キー | 動作 |
|---|---|
| j / k、↓ / ↑ | カーソルを動かす |
| < / >、Home / End | 先頭、末尾に移動する |
| Esc | 1つ戻る。トップレベルでは何もしない(ホームで1つに絞っているときを除く) |
| q、Ctrl+c | どの画面からでも終了する(テキスト入力中の q は文字として入る) |
| ? | その画面のキー一覧をメニューで出す。/ で絞り込み、Enter で選んだキーを押す |

キーは、同じ操作があるものは lazygit の既定に合わせる。確認は Enter または y で進み、Esc または n で取り消す。

### トップレベル3ビュー共通
| キー | 動作 |
|---|---|
| 1 / 2 / 3 | ホーム、ブランチ表、ブラウズに切り替える |
| r / Ctrl+r | リポジトリ選択を開く |
| R | 再取得する |
| / | 絞り込む |
| u | コンソール URL を表示する |

### ホーム
| キー | 動作 |
|---|---|
| ] / [、Tab | 承認待ちと自分の PR を切り替える |
| Enter | レビュー画面を開く |
| Esc | リポジトリ選択の Enter で1つに絞っているとき、監視対象(なければ起動時の対象)に戻す。絞っている間はヘッダーに「<repo> only  Esc back to …」と出す |

ブランチ表のキーは「ブランチ×PR 対応表」の操作を参照。

### ブラウズ
| キー | 動作 |
|---|---|
| Enter / l | フォルダまたはファイルを開く |
| h / Backspace | 親フォルダに戻る |
| b | ref を切り替える |
| Ctrl+d / Ctrl+u、J / K、PgDn / PgUp | ファイル表示で半ページ動かす |
| g / G | 先頭、末尾に移動する |

### リポジトリ選択
| キー | 動作 |
|---|---|
| Enter | そのリポジトリに切り替える(ホームではそのリポジトリだけを出し、ホームの Esc で戻す) |
| w | 監視対象に追加、または解除する |
| p | そのリポジトリの PR 一覧画面を開く |

### レビュー画面

現行のキーをそのまま使い、lazygit のキーも受ける。主なものは c コメント、C インラインコメント、R 返信、a 承認、r 承認取り消し、m / M マージ、x クローズ(閉じた PR では再オープン)、]c / [c 変更箇所への移動、f / Ctrl+g ファイル一覧。

D で下書きの一覧を開き、その中の S でまとめて投稿する(コメントの下書きの節)。

トップレベル用のキー(1〜3、r、u)はレビュー画面では無効にする。これにより r などの衝突を避ける。

## 設定・認証・ローカル状態

設定なしで動き、必要なときだけ設定ファイルを置く。

### 設定ファイル

場所は ~/.config/lazycc/config.json(XDG_CONFIG_HOME に従う)。

```json
{
  "profile": "dev",
  "region": "ap-northeast-1",
  "repos": ["my-service", "my-infra"],
  "pr": {
    "template": ".codecommit/pull_request_template.md",
    "mergeOption": "squash"
  },
  "branch": { "closedPrLookback": 100 },
  "concurrency": 8,
  "issues": { "branch": "issues" },
  "ci": {
    "my-service": { "codebuild": ["my-service-pr-check"], "codepipeline": ["my-service-release"] }
  }
}
```

- issues.branch は issue を置くブランチ(既定 issues)。
- ci はリポジトリ名をキーに、CI 結果を読む CodeBuild プロジェクト(codebuild)と CodePipeline のパイプライン(codepipeline)を並べる。
- pr.mergeOption("ff"、"squash"、"three-way")は、pr merge でフラグを省略したときの方式と、レビュー画面のマージで最初に選ばれている方式になる。
- concurrency は、ひとつのプロファイルとリージョンについて同時に飛ばす CodeCommit API 呼び出しの上限。画面やコマンドが並列に読むもの(ブランチ表のブランチの先頭・open PR・closed PR・承認ルール、ホームの PR・承認ルール・コンフリクト)を合わせて数え、SDK の再試行とその待ちの間も枠を占める。レビュー画面の読み込みと CI の参照(CodeBuild、CodePipeline)は数えない。

### プロファイルとリージョンの優先順位
- --profile、--region フラグ。
- clone 内では git remote URL から読み取った値。
- 環境変数 AWS_PROFILE、AWS_REGION（なければ AWS_DEFAULT_REGION）。
- 設定ファイル。
- AWS SDK の既定値。

remote URL を環境変数より優先するのは、リポジトリのリージョンがシェルの既定リージョンと違う場合に取り違えないため。

### 認証
- AWS SDK の既定の認証チェーンを使う。CloudShell では追加設定なしで動く。
- 自分の ARN は sts:GetCallerIdentity で取得し、使っている認証情報ごとにキャッシュする(キーはアクセスキー ID のハッシュ。ロールやアカウントが変われば取り直す)。
- 認証切れは API エラーから検出し、再認証のコマンドを案内する。

### ローカル状態

場所は ~/.local/state/lazycc/(XDG_STATE_HOME に従う)。
| ファイル | 内容 |
|---|---|
| seen.json | PR ごとの既読の位置。PR の lastActivityDate の値で、以前の版が書いた閲覧時刻も読む(キーはリージョン/アカウント/PR 番号。PR 番号はアカウントとリージョンの中でしか一意でないため。アカウントは作成者の ARN から取る) |
| cache.json | ホームの前回取得結果 |
| identity.json | 認証情報ごとの ARN(キーはアクセスキー ID のハッシュ) |
| drafts.json | PR ごとのコメントの下書き(投稿するまで残す) |

- 状態ファイルが壊れていても起動を止めず、破棄して作り直す。ただし drafts.json は未送信のコメントを持つため捨てない。壊れていたら `drafts.json.bad-<時刻>` に移してから作り直し、読めない(EACCES、EIO など)ときは上書きせず保存を失敗させ、どちらもレビュー画面のヘッダに出す。別の版の lazycc が書いた、この版では読めない下書きは表示も投稿もせず、保存しても消さない(ADR 0009)。
- 状態ファイルは本人だけが読めるよう 0600 で書く(下書きと PR のタイトルを含むため)。
- lazycc を同時に複数動かしても書き込みを失わない。保存はファイルごとのロックファイル(`<ファイル>.lock`。5 秒より古いものは落ちたプロセスの残りとして外す。外すのは `<ファイル>.lock.lock` を取った 1 プロセスだけで、取ったあとにもう一度古さを確かめるので、同時に外そうとしたプロセスが他人の新しいロックを消すことはない)を取ってから読み直し、変更を重ねて一時ファイルと rename で書く。設定ファイルの `repos` の保存も同じロックを取る。
- CloudShell ではホームディレクトリがリージョン単位で永続化されるため、未読状態はセッションをまたいで残る。

## 技術構成

TypeScript と Ink を継続し、CLI と TUI が同じコア層を共有する構成にする。

### 採用技術
| 項目 | 選定 | 理由 |
|---|---|---|
| 言語 | TypeScript | 現行のレビュー画面と API 呼び出しを移植できる |
| TUI | Ink | 同上 |
| AWS | AWS SDK v3(client-codecommit、client-sts。CI 結果に client-codebuild、client-codepipeline) | 同上。CI 結果のクライアントは使うときだけ読み込む |
| git | git コマンドを子プロセスで呼ぶ | 再実装しない原則に従い、git ライブラリの依存を持たない |
| 開発 | Bun、Vitest、oxlint | 現行と同じ |
| 配布 | npm パッケージ(npx で起動) | CloudShell にインストールなしで入る |

### モジュール分割
| 層 | 責務 |
|---|---|
| cli/ | 引数解析、テキストと JSON の出力、終了コード |
| tui/ | Ink の画面(ホーム、ブランチ表、ブラウズ、レビュー、リポジトリ選択) |
| core/ | 受信箱の組み立て、ブランチ状態の判定、PR 下書きの生成 |
| aws/ | CodeCommit、STS、CodeBuild、CodePipeline の呼び出し、ページング、並列取得 |
| git/ | git コマンドの実行。git を呼ぶのはこの層だけ |
| state/ | 設定、キャッシュ、既読の読み書き |

依存の向きは cli/ と tui/ から core/ へ、core/ から aws/、git/、state/ への一方向にする。

### git 層が呼ぶコマンド
| 用途 | コマンド |
|---|---|
| 現在のブランチ | git symbolic-ref --short HEAD |
| remote URL | git remote get-url origin |
| 未 push の確認 | git rev-list --count origin/<branch>..<branch> |
| push | git push -u origin <branch> |
| コミット一覧 | git log --reverse <base>..HEAD |
| ahead/behind | git rev-list --left-right --count origin/<default>...origin/<branch> |
| ブランチ情報 | git for-each-ref refs/remotes/origin |
| diff | git diff <mergeBase>..<sourceCommit> |
| fetch | git fetch origin [<ref>...] |
| 切り替え | git switch <branch> |
| clone | git clone <url> |

### 非機能要件
- CLI サブコマンドは Ink と React を読み込まない。TUI を開くときだけ遅延 import する。
- CLI のコールドスタートは、API 待ちを除いて 300ms 以内を目標にする。
- CloudShell 同梱の Node.js で npx 起動できること。Bun を必須にしない。
- API のスロットリングは SDK の再試行に任せ、並列数は設定値で抑える。
- テストは aws/ を SDK のモックで、git/ を一時リポジトリで検証する。
- 他人が書いたテキスト(PR のタイトルと本文、コメント、コミットメッセージ、ファイルの中身、マージ競合のファイル一覧)は、制御文字をキャレット表記(^[ など)にしてから端末に出す。エスケープシーケンスで画面やクリップボードを書き換えられないようにするため。ファイルパスのように API へ送り返す識別子は変えない。
- TUI の画面は端末の行数に収める。収まらないと Ink がその場で描き直せず、画面が流れる。diff・コメント・一覧の行と見出しの行は端末の幅で切り(末尾に …)、折り返さない。diff とコメントのタブは 8 桁ごとの位置まで空白にする。位置は diff なら +/- の後の本文の先頭から、コメントなら行の先頭から数える。
- ホームの行は、端末が狭いとリポジトリ名の列から縮め(6 桁まで)、次に日付、作成者または承認ルールの列を外して、タイトルに 10 桁を残す。
- ブランチ表の行は、端末が狭いとブランチ名の列から縮め(既定ブランチの印を含めて 14 桁まで。PR のある行があれば PR の列に 16 桁を残す)、次に最終コミット、ahead/behind の列を外す。PR の列は残りの幅に収める。1 ブランチは幅 40 以上で常に 1 行。
- 外から来る入力(remote URL、設定ファイル、コミットメッセージ、PR のタイトルと本文)を扱う処理と、フラグの組み合わせで分岐する処理は、fast-check のプロパティテスト(*.prop.test.ts)で入力を生成して確かめる。入力の組み合わせが有限で小さいもの(リポジトリの推定)は全組み合わせを仕様と突き合わせる。
- TUI は、ビルドした dist/cli.mjs を擬似端末で動かし、画面を端末エミュレータ(xterm.js)で読む E2E シナリオでも確かめる(docs/dev/e2e.md)。相手はモックの CodeCommit で、操作の結果(コメントの本文と位置、承認、マージ、ブランチ)はその API に問い合わせて確かめる。キーのまとまった到着、端末のリサイズ、制御文字の注入など、コンポーネント単位のテストで再現できないものを受け持つ。

## IAM 権限

閲覧だけなら参照系アクションで動き、書き込みは機能ごとに分かれる。アクション名は codecommit: を省略している。
| 機能 | 必要なアクション |
|---|---|
| ホーム、PR 一覧 | ListRepositories、ListPullRequests、GetPullRequest、GetPullRequestApprovalStates、EvaluatePullRequestApprovalRules、GetMergeConflicts |
| PR 作成 | GetRepository、ListPullRequests、GetPullRequest、GetBranch(clone 外のみ)、CreatePullRequest、GitPush |
| PR 編集(pr edit) | GetPullRequest、ListPullRequests(ID 省略時)、UpdatePullRequestTitle、UpdatePullRequestDescription |
| ブランチ表 | ListBranches、GetBranch、GetRepository、ListPullRequests、GetPullRequest、EvaluatePullRequestApprovalRules、DeleteBranch(削除時のみ) |
| ブラウズ | GetFolder、GetFile、ListBranches、GetRepository(--ref 省略時) |
| pr diff | GetPullRequest、ListPullRequests(ID 省略時)。clone 外かコミットが手元にないときは GetDifferences、GetBlob |
| レビュー(閲覧)、pr view、pr status | GetPullRequest、ListPullRequests(ID 省略時)、GetPullRequestApprovalStates、EvaluatePullRequestApprovalRules、GetMergeConflicts、GetCommit、GetDifferences、GetBlob、GetCommentsForPullRequest、GetCommentReactions、DescribePullRequestEvents |
| レビュー(書き込み) | PostCommentForPullRequest、PostCommentReply、UpdateComment、DeleteCommentContent、PutCommentReaction、UpdatePullRequestApprovalState、UpdatePullRequestStatus、MergePullRequestByFastForward、MergePullRequestBySquash、MergePullRequestByThreeWay |
| checkout | GetPullRequest、GitPull |
| clone | GetRepository、GitPull |
| fetch(clone 内の diff) | GitPull |
| issue(閲覧) | GetBranch、GetFolder、GetFile |
| issue(書き込み) | GetBranch、GetFolder、GetFile、CreateCommit。ブランチを作るときだけ GetRepository、CreateBranch |
| CI 結果(設定の ci にあるリポジトリのみ) | codebuild:ListBuildsForProject、codebuild:BatchGetBuilds、codepipeline:ListPipelineExecutions |

- sts:GetCallerIdentity は権限の付与なしで呼べる。
- 権限不足のエラーでは、不足しているアクション名を表示する。

## 実装フェーズ

最優先の PR 作成を TUI なしで先に出し、現行ツールと並行して使い始める。
| フェーズ | 範囲 | 完了条件 |
|---|---|---|
| 1. CLI 基盤と PR 作成 | リポジトリ推定、設定、git/ 層、pr create、pr list、pr view(テキスト)、pr status、--json | clone 内で lazycc pr create --fill --push がコンソールなしで完結する |
| 2. TUI とブランチ表 | TUI の枠組み、レビュー画面の移植、branch、pr checkout、clone | ブランチ表から PR 作成とレビューに進める。現行のレビュー機能がすべて動く |
| 3. ホーム | 横断取得、キャッシュ、既読、status、リポジトリ選択と監視対象 | 承認待ちと自分の PR の確認が lazycc の起動だけで済む |
| 4. ブラウズと残りの CLI | browse、pr comment、pr approve、pr merge、pr close、シェル補完 | CloudShell で clone なしにコードを読める |
| 5. CI 結果 | 設定の ci、pr view、pr status、レビュー画面、ホームへの表示 | 設定したリポジトリの PR で、ソースコミットの CodeBuild と CodePipeline の結果が見える |

## 決定事項

仕様書の初版で未決だった8つの論点と、その後に決めたことの結論。詳細と根拠は各 ADR にある。

| 論点 | 結論 | ADR |
|---|---|---|
| コマンド名とパッケージ名 | コマンドは `lazycc`、npm パッケージは `lazycodecommit` | [0001](../adr/0001-command-and-package-name.md) |
| 言語 | TypeScript を継続し、Go には移さない | [0002](../adr/0002-language-and-runtime.md) |
| 設定ファイル形式 | JSON | [0003](../adr/0003-config-format.md) |
| PR テンプレートの置き場所 | `.codecommit/pull_request_template.md` を既定にし、設定で変更できる | [0004](../adr/0004-pr-template-location.md) |
| 承認待ちの定義 | 簡易条件に、承認プールに自分が入っているかの条件を足す | [0005](../adr/0005-awaiting-my-approval.md) |
| 未読判定の検証 | フェーズ3の完了条件として実機で確認する | [0006](../adr/0006-unread-detection.md) |
| CI 結果の表示 | フェーズ5で、設定に書いたプロジェクトとパイプラインの実行をソースコミットで PR に結び付ける | [0010](../adr/0010-ci-results.md)(0007 を置き換え) |
| コメントの下書き一括投稿 | フェーズ1〜4に入れず、その後に下書きを保存して 1 件ずつ投稿する形で入れる | [0007](../adr/0007-out-of-phase-features.md)、[0009](../adr/0009-comment-drafts.md) |
| マージ方式の既定値 | フラグがなければ設定の `pr.mergeOption` を使う | [0008](../adr/0008-merge-option-default.md) |
| Issue | 専用ブランチ `issues` の `issue/` にファイルで持ち、API だけで読み書きする | [0011](../adr/0011-issues-in-repository.md) |
| 承認ルールの override | `pr override [--revoke]` とレビュー画面の `O`。満たされていないルールがなければ断り、merge は変えない | [0012](../adr/0012-approval-rule-override.md) |
