# README のデモ GIF

README の `docs/demo.gif` は、ビルドした `dist/cli.mjs` を pty 上で動かし、
スタンドインの CodeCommit（`scripts/realcheck/mock-server.mjs`）相手に録画したもの。
AWS アカウントはいらない。画面が変わったら撮り直す。

```bash
bun run demo     # ビルド → 録画 → docs/demo.gif を書き換える
```

Playwright（Chromium 付き）と ffmpeg が要る。Playwright は依存に入れていないので、
手元にあるものを使う（`npm i -g playwright && npx playwright install chromium` など）。

| ファイル | 役割 |
| --- | --- |
| `scripts/demo/seed.ts` | 架空の EC サイトの 3 リポジトリと PR。呼び出し元は `sam`、レビュー相手は `maya` などの架空の名前。アカウント ID は AWS のドキュメント用の `123456789012` |
| `scripts/demo/record.ts` | e2e のハーネス（`e2e/harness/tty.ts`）でキーを押し、出力を時刻つきで asciicast v2 に書く。操作の筋書きもここ |
| `scripts/demo/render.mjs` | asciicast を xterm.js（ヘッドレス Chromium）で再生し、画面が変わるたびに撮って ffmpeg で GIF にする |

筋書き: ホームの承認待ち → 自分の PR → PR を開く → 次のファイル → 変更行に
インラインコメント → 承認 → ホームに戻ると承認待ちから消えている。

README の幅（約 880px）で縮まずに読めるよう、端末は 100x24、フォント 14px で
撮っている。サイズは 400 KB 前後。
