# sabakan-guard

サーバー自身が異常を検知し、一次対処と通知を行う自己監視エージェント。
外部の監視が対応できない時間帯でも、プロセス停止・接続喪失・リソース逼迫・
ログ肥大・HTTP 無応答を検知して、再起動や切り捨てといった対処と
Discord Webhook 通知を完結させます。

TypeScript + Bun 製で、単一バイナリとして配布できます（ランタイム依存なし）。
systemd timer で1分間隔に実行する想定です（常駐デーモンではありません）。

## 特徴

- **宣言型チェック**: プロセス（pm2 / systemd）、確立済み接続、リソース閾値、
  ログ肥大、HTTP ヘルスチェック、TLS 証明書期限、inode 使用率、待ち受けポート、
  systemd タイマー、任意コマンドを TOML で宣言するだけ。
  台ごとの差分は設定ファイルに閉じます。
- **unknown 状態**: 監視コマンド自体の取得失敗を「正常」とも「異常」とも
  区別し、誤った再起動をしません。取得失敗自体も通知します。
- **通知の抑制と復旧通知**: 同一事象はクールダウン中再通知せず、
  復旧したら知らせます。送信失敗はリトライ＋永続キューで再送します。
- **ステータスボード**: Discord の1メッセージを PATCH 編集し続けます
  （再投稿による未読や孤児メッセージがありません）。
- **安全な既定値**: 対処（再起動・切り捨て）は明示 opt-in。
  導入は dry-run（検知のみ）から始めるフローです。
- **利用者向けお知らせ**（任意）: 障害が一定時間継続したら1回、
  復旧したら1回だけ、設定した文面テンプレートで投稿します。

## クイックスタート

前提: Linux、監視対象に応じて pm2 / systemd / iproute2 (`ss`)。
ビルドには [Bun](https://bun.sh) が必要です（実行時は不要）。

```bash
bun install
bun run build            # dist/sabakan-guard (linux-x64 単一バイナリ)
sudo install -m 0755 dist/sabakan-guard /usr/local/bin/sabakan-guard

sudo mkdir -p /etc/sabakan /var/lib/sabakan/guard
sudo cp examples/guard.example.toml /etc/sabakan/guard.toml
sudoedit /etc/sabakan/guard.toml   # 自分の環境に合わせて編集

# Webhook URL は秘密情報。設定ファイルには書かず環境変数で渡す
sudo install -m 0600 deploy/env.example /etc/sabakan/guard.env
sudoedit /etc/sabakan/guard.env

# まず dry-run で判定を確認する (対処・通知・状態保存はしない)
sudo /usr/local/bin/sabakan-guard run --config /etc/sabakan/guard.toml --dry-run

# 問題なければ timer を有効化する
sudo cp deploy/sabakan-guard.service deploy/sabakan-guard.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sabakan-guard.timer
```

dry-run で数日判定を確認したら、設定の `dryRun = false` にし、
さらに様子を見てから `actions.enabled = true` で対処を有効化してください。

cron しか使えない環境向けの例は `deploy/cron.example` にあります。

## 設定

設定例は [`examples/guard.example.toml`](examples/guard.example.toml) が正です。
主な項目:

| 項目 | 説明 |
|---|---|
| `name` | 通知・ボードに表示する名前 |
| `stateDir` | 状態（`state.json` / `events.jsonl` / `guard.log`）の置き場所 |
| `dryRun` | 検知のみ行い、対処・通知・本番状態保存をしない |
| `dryRunStateDir` | 任意。dry-run 結果の専用出力先（本番と分けてポータル等から読める） |
| `exclude` | チェック id / 対象名による除外（全チェックに適用） |
| `[actions]` | 対処の有効化、再起動クールダウン、失敗時バックオフ、最大試行 |
| `[notify]` | 管理者通知（discord / generic）、再通知クールダウン、ボード、文面テンプレート |
| `[publicNotice]` | 利用者向けお知らせの有効化と継続時間 |
| `[[checks]]` | チェック宣言（下表） |

チェック種別:

| type | 内容 | 主な項目 |
|---|---|---|
| `process` | pm2 / systemd プロセスの稼働確認 | `manager`, `target` |
| `connection` | 確立済み接続の有無（接続喪失検知） | `target`, `port`, `failureThreshold`, `graceSec` |
| `resource` | ディスク / メモリ空き / スワップ閾値（通知のみ） | `metric`, `path`, `thresholdPct` |
| `log-file` | ログ肥大（上限超過で切り捨て） | `path`, `maxBytes`, `action.keepBytes` |
| `http` | HTTP ヘルスチェック | `url`, `expectStatus`, `expectBodyIncludes`, `action` |
| `certificate` | TLS 証明書の期限（接続先またはファイル） | `host`+`port` または `path`, `warnDays`（既定14） |
| `inode` | inode 使用率 | `path`（既定 `/`）, `thresholdPct`（既定85） |
| `listening-port` | 期待ポートの LISTEN 有無、想定外ポート検知（任意） | `ports`, `protocol`, `detectUnexpected`, `allowedPorts` |
| `systemd-timer` | タイマーの状態・次回実行・起動先の最終結果 | `units`（未指定=全件）, `expectActive`, `checkLastResult`, `overdueGraceSec` |
| `command` | 任意コマンドの終了コード | `command`, `expectExit` |

環境変数（設定ファイルより優先）: `SABAKAN_GUARD_CONFIG`, `SABAKAN_GUARD_WEBHOOK_URL`,
`SABAKAN_GUARD_PUBLIC_WEBHOOK_URL`, `SABAKAN_GUARD_DRY_RUN`, `SABAKAN_GUARD_ACTIONS_ENABLED`,
`SABAKAN_GUARD_STATE_DIR`, `SABAKAN_GUARD_DRY_RUN_STATE_DIR`, `SABAKAN_GUARD_NAME`。

新チェックの注意:

- `certificate` は期限切れ・自己署名でも期限を観測するため、TLS 接続時に
  証明書検証を行いません（検証の成否ではなく期限だけを見ます）。
  接続・ファイル取得に失敗した場合は unknown です。
- `inode` は overlayfs 等 inode 総数が 0 のファイルシステムでは unknown になります。
- `listening-port` の想定外検知（`detectUnexpected`）は既定で無効です。
  有効化前に現在の待ち受け一覧を確認し、`allowedPorts` を整えてください。
- `systemd-timer` の全件モードでは inactive なタイマーは既定で異常としません
  （意図的に止めているものが多いため）。`units` 指定時は inactive も異常です。
  モノトニックタイマー（`OnUnitActiveSec` 等）は次回実行予定が取得できず
  `nextElapseAt` が null になる場合があります。
- いずれも対処は既定で無く、`[checks.action]` を書いた場合のみ
  クールダウン・バックオフ付きで実行されます（`actions.enabled` が前提）。

## 状態ファイル形式（他ツール連携）

`stateDir/state.json` と `stateDir/events.jsonl` は、ポータル等の他ツールが
読み取る前提の安定した形式です。追加は後方互換な任意フィールドのみで行い、
読み手は未知のキーを無視してください。

- `state.json`: `version`（現在 1）、`host`、`dryRun`（この状態を書いた実行が
  dry-run か）、`actionsEnabled`、`lastRunAt`（epoch ms）、`lastRunSummary`
  （件数集計）、`checks`（チェックごとの最終観測スナップショット:
  type / label / status / detail / summary / checkedAt / 構造化 `data`。
  タイマー一覧や証明書残日数もここに入ります）、`incidents`
  （状態機械＋最終観測・最終対処 `lastActionDetail` / `lastActionOk` /
  `lastActionDryRun`）。
- `events.jsonl`: 1行1イベント（`at` ISO 8601、`host`、`checkId`、`kind`、
  `message`、`dryRun`、任意の構造化 `data`）。
- 注意: `state.json` の `queue`（未送信通知）には Webhook URL が含まれます。
  ファイルをそのまま外部へ公開しないでください。
- dry-run は本番 `stateDir` に一切書きません。`dryRunStateDir` を設定すると
  dry-run 結果だけをそちらへ書き（`dryRun: true`、`queue` は空にして件数のみ）、
  並行稼働中の dry-run 判定をポータルから読めます。dry-run のロックも
  本番とは別になるため、互いを止めません。

コマンド: `run` / `validate` / `status` / `import-legacy --from <dir>`。
詳細は `sabakan-guard --help` を参照してください。

## セキュリティ注意

- 対処（他ユーザーのプロセス再起動、ログ切り捨て）には root が必要な
  場合があります。不要な場合は専用ユーザーで動かし、対象を絞ってください。
  root で動かす場合は、設定ファイルとバイナリの書き換え権限を厳密に管理してください。
- Webhook URL は秘密情報です。設定ファイルやリポジトリに書かず、
  環境変数か `chmod 600` のファイル（`webhookUrlFile`）で渡してください。
  設定ファイル内に書かれた URL は無視されます。
- `command` チェックと対処コマンドは設定ファイルに書かれた内容をそのまま
  実行します。設定ファイルは信頼できる人だけが編集できるようにしてください。
- 実運用の設定（実プロセス名・実 URL・文面）は公開リポジトリに含めず、
  各サーバーのローカル配置で管理してください。

## 開発

```bash
bun install
bun run typecheck
bun test
bash scripts/check-public.sh   # 個人情報・秘密情報の混入チェック
bun run build
```

設計の詳細は [DESIGN.md](DESIGN.md)、旧版からの移行は
[docs/migration.md](docs/migration.md) を参照してください。

## ライセンス

MIT（[LICENSE](LICENSE)）
