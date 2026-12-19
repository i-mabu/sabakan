# 旧版（Bash）からの移行手順

対処主体は常に1つだけに保ちます。新版は dry-run で並行稼働させて
判定の一致を確認してから、台ごとに切り替えます。

## 1. 設定の用意

旧版の環境変数・ロール・固定値を、新版の宣言型チェックに翻訳します。

| 旧版 | 新版 |
|---|---|
| ロール分岐（台ごとの固定プロセス・ポート・文面） | 台ごとの `guard.toml` に `[[checks]]` を並べる |
| プロセス停止 → 再起動 | `type = "process"`（対処は既定で再起動） |
| 接続喪失（2回連続）→ 再起動 | `type = "connection"`, `failureThreshold = 2`（1分間隔では約2分判定。旧来の約10分に合わせるなら 10） |
| ディスク/メモリ/スワップ閾値 | `type = "resource"` |
| ログ肥大 → 切り捨て | `type = "log-file"` |
| 応答確認（固定文字列） | `type = "http"`, `expectBodyIncludes` に期待文字列を設定 |
| `ignore.txt` | `exclude = ["対象名", ...]`（全チェックに適用） |
| Webhook URL ファイル | 環境変数 `SABAKAN_GUARD_WEBHOOK_URL` か `webhookUrlFile`（chmod 600） |
| 利用者向けお知らせ | `[publicNotice]` + チェックごとの `publicNotice.feature`、文面は `[notify.templates]` |

通知文面はテンプレート化されています。旧版の文面をそのまま再現したい場合は、
実文を公開リポジトリに含めず、各台のローカル設定の
`[notify.templates]` に書いてください（`{host}` `{feature}` `{since}` `{until}` が使えます）。

## 2. dry-run 並行稼働

```bash
# 新版を配置し、旧版 cron はそのまま動かす
sabakan-guard validate --config /etc/sabakan/guard.toml
sabakan-guard run --config /etc/sabakan/guard.toml --dry-run
```

- dry-run は対処・通知・状態保存を一切しないため、旧版と二重対処になりません。
- 数日、旧版の通知・ボードと新版 dry-run の判定（標準出力 / journal）を突き合わせます。
- systemd timer で回す場合は、まず unit の `ExecStart` に `--dry-run` を付けて有効化します。

## 3. 状態の取り込み（任意）

旧版の最終再起動時刻・お知らせ状態・ボード ID を引き継げます。

```bash
sabakan-guard import-legacy --from /root/sabakan-guard --config /etc/sabakan/guard.toml
```

チェック id / 対象名 / 機能名に一致するものだけが取り込まれます。
ボード ID を引き継ぐと、既存ボードメッセージを PATCH 編集し続けられます。

## 4. 切替（台ごとに）

1. 旧版 cron を停止する（対処主体を空にするのは一瞬だけにする）。
2. 新版設定の `dryRun = false` にする（この時点では通知のみ、対処は無効のまま）。
3. timer を有効化し、通知とボード更新を確認する。
4. 問題なければ `actions.enabled = true` で対処を有効化する。

二重対処防止のため、旧版 cron と新版の対処有効化を同時に走らせないでください。
新版同士の多重起動はロックファイルで防止されます。

## 5. ロールバック

新版 timer を停止し、旧版 cron を再有効化するだけです。
旧版のスクリプトと状態ファイルは切替後もしばらく残しておいてください。
新版の状態（`state.json`）は旧版に影響しません。

## 6. 公開について

公開する場合は、旧リポジトリの履歴を引き継がず、
汎用化済みの新版ツリーだけを新規リポジトリの初回コミットにしてください。
実運用設定（実プロセス名・文面・Webhook）は各台ローカルで管理します。
