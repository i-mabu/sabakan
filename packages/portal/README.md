# 🖥️ sabakan-portal

_自分のサーバー（VPS・自宅サーバー等）をブラウザから監視・管理するための統合管理ポータル。TypeScript + Bun の単一バイナリに React フロントエンドを埋め込んでいます。_

| 項目 | 内容 |
|---|---|
| バージョン | v2.1.0 |
| 状態 | 開発中 |
| 実装 | TypeScript + Bun 1.4（`Bun.serve` / `bun:sqlite` / `Bun.Terminal` PTY）+ React / Vite。ランタイム依存ゼロの単一バイナリ配布 |
| ライセンス | [MIT](LICENSE) |
| 設計 | [DESIGN.md](DESIGN.md) / 移行手順 [docs/migration-checklist.md](docs/migration-checklist.md) |

> **⚠️ セキュリティ上の前提（必読）**
>
> sabakan-portal には**ログイン認証がありません**。信頼できるネットワーク
> （推奨: Tailscale の tailnet 内）からのみ到達できる場所で使うためのツールです。
> **公開ネットワーク（インターネット）に直接晒さないでください。**
> 既定値は安全側（`127.0.0.1` バインド、危険な機能はすべて無効）にしてありますが、
> 機能を opt-in して root で実行すれば、到達できる人は root 相当の操作ができます。
> 詳細は「セキュリティ」節と [SECURITY.md](SECURITY.md) を参照してください。

## 📖 概要

複数台のサーバーを運用していると、「各台の状態を1画面で見たい」「ログやファイルを
ブラウザで確認したい」「ちょっとした操作のために毎回 SSH したくない」という場面が
出てきます。sabakan-portal は各ホストに1つずつ配置し、ピア設定で互いを参照することで、
複数台のサマリー横断表示と台ごとの詳細管理を1つの UI で提供します。

旧版（Python 標準ライブラリのみ・素の JS/CSS）の後継として、UI 刷新と機能追加を
主目的にフレームワーク＋型付きバックエンドへ全面刷新したのが v2 です。
ピア解決は MagicDNS 名、自ホストのバインドは（opt-in 時のみ）起動時の
Tailscale IP 自動検出を使い、IP アドレスの直書きに依存しない構成にしています。
ブラウザ経由の CSRF / DNS リバインディング対策として、Origin / Host 許可リストと
CSRF ガードを必須化しています。

## ✨ 機能

- **マルチホスト・ホーム**: 設定したピア（自ホスト含む）のサマリー（生死・
  CPU / メモリ / ディスク・異常バッジ・稼働サービス数）を並べ、ホストを選んで詳細へ。
  ヘッダーに常設ステータスバーと最終更新時刻・接続状態表示。
- **監視ダッシュボード**: CPU・メモリ・スワップ・ディスク・負荷・uptime・
  ネットワーク速度・プロセス上位、systemd / pm2 サービスの状態、
  apt 更新件数・reboot-required 表示。更新は SSE（ポーリング廃止）。
  サービスの start / stop / restart とサーバー再起動は opt-in（下記 features）。
- **履歴グラフ**: メトリクスを1分粒度で sqlite に保存（既定7日保持、設定可能）。
  スパークラインと詳細グラフで推移・ピーク・障害時の振り返りができます。
- **アラート通知**: CPU / メモリ / ディスクのしきい値、サービス failed、
  ピア到達不可を評価し、汎用 Webhook（Discord / Slack 形式対応）へ通知。
  クールダウンと復旧通知つき。通知先 URL は環境変数 `SABAKAN_PORTAL_WEBHOOK_URL`
  のみで渡します（未設定なら画面・履歴のみ）。
- **Tailscale 状態**（任意）: Tailscale が使える環境では、自ホストとピアの一覧
  （MagicDNS 名・オンライン状態・direct / relay・鍵期限）を表示します。
- **監査ログ**: サービス操作・再起動・ファイル操作・デプロイ・ターミナル開始/終了などを
  「誰が（Tailscale identity または送信元 IP）・いつ・何を」記録し、画面で確認できます。
- **Web ターミナル**（opt-in: `features.terminal`）: xterm.js + WebSocket + PTY で
  実行ユーザーのログインシェル。リサイズ追随。
- **ファイルマネージャー**: 一覧・閲覧・ダウンロード。編集・アップロード・作成・
  改名・削除は opt-in（`features.fileWrite`）。パスは realpath 検証つき。
- **ログビューア**: pm2 / journal / `/var/log` のログ末尾表示、行数切替、
  文字列フィルタ、色分け。
- **アプリのデプロイ**（`deployTargets` を設定したホストのみ）: ZIP アップロード →
  検査（`../`・symlink 拒否、件数/サイズ上限）→ 確認 → バックアップ（直近5件）→
  上書き反映（`.env` / `venv` / `.git` / `__pycache__` 等は保護）→
  pm2 管理下の対象は再起動 / 新規登録。
- **デプロイ差分・復元・ヘルスチェック**: 反映前に追加/変更/同一/保護対象/残るファイルを
  プレビュー。バックアップ一覧からワンクリック復元（opt-in: `features.deployRestore`、
  復元直前の安全バックアップ付き、保護対象は現在値を維持）。対象ごとに
  `healthUrl` / `healthCmd` を宣言すると反映後に確認し、失敗時は自動ロールバックします。
- **設定 GUI**（opt-in: `features.configEdit`）: 監視サービス・アラート閾値・guard
  チェック宣言・features を画面から編集。検証 → バックアップ → 原子的保存。
  秘密（Webhook URL）は表示・保存しません。即時反映と再起動要否を明示します。
- **全台一括操作**（opt-in: `features.bulkActions`）: apt 更新確認やサービス
  start/stop/restart を選択した台へピア API 経由で実行し、部分失敗を含め結果一覧を表示。
- **自己アップデート**（opt-in: `features.selfUpdate`）: `[[updateComponents]]` に
  宣言した取得元 URL（https）と SHA-256 のみを受け付け、不一致は拒否。
  別名配置 → 検証 → 切替（旧バイナリは `.prev` に保持）→ 再起動 → ヘルスチェック →
  失敗時は自動で戻します。全台配布も各台が自台宣言の取得元から取得します。
  取得元は GitHub Releases 等の公開 URL でも、`updateArtifactsDir` を設定した
  portal 自身の `/updates/<filename>` 読み取り専用配布でも構いません
  （プライベートネットワーク内で完結させたい場合。basename のみ・一覧なし・
  GET/HEAD のみで、取得側の SHA-256 検証が改ざんを検出します）。
  公開リポジトリへ移行したら、宣言の URL を Releases の URL へ切り替えるだけです。
- **PWA / Web Push**（Push は opt-in: `features.push`）: ホーム画面追加、
  オフライン時のアプリシェル表示（API はキャッシュしないため鮮度表示は壊れません）、
  アラートの Web Push 通知。VAPID 鍵は各台ローカル生成（`dataDir/vapid.json`、0600）。
- **自己監視（guard）状態表示**（任意・opt-in）: `[guard] stateDir` を設定すると、
  外部の自己監視ツールの状態ファイル（`state.json` / `events.jsonl`）を読み取り専用で
  ホームに表示します（各台のチェック結果・直近イベント・最終対処・dry-run 表示）。
  未設定なら非表示、ファイル不在・破損・鮮度切れは劣化表示になります。対処の実行は
  guard 側の役割で、portal は表示のみです。
- **障害タイムライン**: メトリクスのしきい値超過区間・guard イベント・デプロイ・
  監査ログ・アラートを時系列に統合表示（期間・種別フィルタ付き）。
- **全台横断ログ検索**: pm2 / journal / guard / `/var/log` を全台横断で検索
  （文字列・正規表現、台あたり件数上限、部分失敗表示）。単一ログの SSE follow
  ストリーミングとダウンロードにも対応します。
- **ディスク内訳**: マウント別使用率・inode 表示と、大きなディレクトリ Top
  （走査は手動実行＋キャッシュ、対象は設定 `disk.paths` 配下のみ）。
- **サービスリンク**: 設定（`links`）のリンクをチップ表示。
- **UI**: ダーク基調＋ライト / システム追随の切替、レスポンシブ（モバイル対応）、
  トースト＋モーダル、URL ハッシュによるディープリンク。

### 任意機能（環境依存）

以下は特定環境向けの任意機能です。無くても本体は動作します。

| 機能 | 前提 | 無い場合 |
|---|---|---|
| Tailscale 状態表示・`bind = "auto"`・MagicDNS ピア解決 | Tailscale | 状態表示は無効。`bind = "auto"` は `127.0.0.1` にフォールバック（ログ明示） |
| systemd サービス監視・操作、journal ログ | systemd | 該当表示が空になる |
| pm2 サービス監視・操作、pm2 ログ、デプロイ後の再起動 | pm2 | 該当表示が空になる |
| apt 更新件数表示 | Debian / Ubuntu 系（apt） | 表示されない |
| Webhook アラート通知 | Discord / Slack / 汎用 Webhook の URL | 画面・履歴のみに記録 |
| 外部の自己監視ツール（guard）との連携 | `[guard] stateDir` 設定 | guard 状態表示・guard ログ検索が非表示（本体は単独動作） |

## 📋 前提条件

- **Linux**（x86_64。単一バイナリは linux-x64 向け。開発・ビルドは他環境でも可）
- systemd（任意。サービス監視・操作と常駐化に使用。無くても直接実行は可能）
- Tailscale（任意。推奨構成。tailnet 内運用・MagicDNS・Serve identity に使用）
- pm2（任意。pm2 管理プロセスの監視・操作・デプロイ後再起動に使用）
- ビルドする場合のみ Bun 1.4 系（配布先に Bun / Node のインストールは不要）

## 🚀 クイックスタート

### 1. バイナリを取得する

リリース／CI 成果物の単一バイナリを取得するか、自分でビルドします。

```bash
bun install
bun run build        # → dist/sabakan-portal（linux-x64 単一バイナリ）
```

### 2. 既定の安全設定で起動する

設定ファイル無しで起動できます。既定値は `127.0.0.1:8800` バインド、
ピアなし、ファイルルートはホームディレクトリ、危険な機能はすべて無効です。

```bash
./dist/sabakan-portal
# ブラウザまたは curl で確認
curl -fsS http://127.0.0.1:8800/healthz
```

ブラウザで `http://127.0.0.1:8800` を開き、監視画面が表示されることを確認してください
（リモートホストの場合は SSH ポートフォワード等で `127.0.0.1` に繋いでください）。

### 3. 設定ファイルを用意する

テンプレートをコピーして実値を書き、ホストのローカルに配置します。
**実値ファイルはリポジトリにコミットしないでください**
（`hosts/*.toml` は `.gitignore` 対象。手順は [hosts/README.md](hosts/README.md)）。

```bash
cp hosts/host-b.example.toml /tmp/portal.toml   # 最小構成例から始めるのがおすすめ
$EDITOR /tmp/portal.toml
sudo install -d -m 0755 /etc/sabakan
sudo install -m 0644 /tmp/portal.toml /etc/sabakan/portal.toml
SABAKAN_PORTAL_CONFIG=/etc/sabakan/portal.toml ./dist/sabakan-portal
```

Tailscale 内運用の推奨例は `hosts/host-a.example.toml`
（`bind = "auto"`、features 全有効、`root = "/"`、peers の MagicDNS 例）です。

### 4. 必要な機能だけ opt-in する

危険な機能はすべて既定で無効です。必要なものだけを `[features]` で有効化してください。

```toml
[features]
terminal = true        # Web ターミナル
fileWrite = true       # ファイル書き込み系
serviceActions = true  # サービス start / stop / restart
reboot = true          # サーバー再起動
```

環境変数 `SABAKAN_PORTAL_ENABLE_TERMINAL` / `SABAKAN_PORTAL_ENABLE_FILE_WRITE` /
`SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS` / `SABAKAN_PORTAL_ENABLE_REBOOT` でも有効化できます。
デプロイ機能は `deployTargets` を設定すること自体が opt-in です。

### 5. systemd で常駐させる（任意）

```bash
sudo install -d -m 0755 /opt/sabakan
sudo install -m 0755 dist/sabakan-portal /usr/local/bin/sabakan-portal
sudo install -m 0644 deploy/sabakan-portal.service /etc/systemd/system/
# Webhook を使う場合のみ（0600）
sudo install -m 0600 deploy/env.example /etc/sabakan/portal.env
sudoedit /etc/sabakan/portal.env
sudo systemctl daemon-reload
sudo systemctl enable --now sabakan-portal
```

旧版からの移行（並行稼働・切替・ロールバック）は
[docs/migration-checklist.md](docs/migration-checklist.md) を参照してください。

## 🔒 セキュリティ

- **認証なし設計**: ログイン機能はありません。到達可能性そのものが認可です。
  信頼できるネットワーク内でのみ使ってください。
- **公開ネットワークに晒さない**: `0.0.0.0` バインドやポート開放で
  インターネットに公開しないでください。既定の `127.0.0.1` か、
  Tailscale 内（`bind = "auto"` または Tailscale Serve 経由）が推奨構成です。
- **Tailscale 内運用が推奨**: tailnet 参加端末からのみ到達でき、MagicDNS 名で
  ピア解決できます。Serve 経由では identity ヘッダが監査ログに記録され、
  `allowedUsers` による任意の許可リストも使えます（ただし直接アクセス時は
  identity ヘッダを偽装しうるため、厳密な認証としては扱わないでください）。
- **root 実行の危険性**: ターミナル・ファイル操作・サービス操作・再起動を
  フルに使うには root 実行が前提になりますが、その分、到達した人は root 相当の
  操作ができます。監視・閲覧だけなら一般ユーザーでの実行を検討し、features は
  必要最小限に絞ってください。
- **ブラウザ経由の攻撃対策**: Origin / Host 許可リスト、変更系リクエストへの
  CSRF ガード（カスタムヘッダ必須）、WebSocket アップグレード時の Origin 検証、
  realpath 検証、本文 / WS サイズ上限を実装しています。ただしこれは
  「信頼できるネットワーク内」という前提を補強するもので、公開運用を
  安全にするものではありません。
- **秘密の扱い**: Webhook URL 等の秘密は環境変数のみで渡し、設定ファイルや
  リポジトリに書かないでください（`.env.example` / `deploy/env.example` 参照）。

脆弱性の報告方法は [SECURITY.md](SECURITY.md) を参照してください。

## 🧱 構成

```mermaid
flowchart TB
    browser["ブラウザ<br/>(信頼できるネットワーク内の端末。推奨: Tailscale 参加端末)"]
    subgraph portal["sabakan-portal (Bun 単一バイナリ、systemd 任意)"]
        server["src/server/<br/>バックエンド (Bun.serve、API /api/v2、SSE、WebSocket PTY)"]
        config["設定<br/>portal.toml + 環境変数上書き"]
        db[("履歴/監査<br/>bun:sqlite (dataDir 配下、WAL)")]
        alerts["アラート<br/>しきい値評価"]
        updates["更新アーティファクト配布<br/>/updates/ (updateArtifactsDir 設定時のみ)"]
        web["src/web/<br/>React / Vite フロントエンド (バイナリに埋め込み)"]
        shared["src/shared/<br/>共通の型定義 (API の正本)"]
        server --- config
        server --- db
        server --- alerts
        server --- updates
        server --- web
        server --- shared
    end
    webhook["Webhook 通知"]
    browser -->|"http://127.0.0.1:8800 (既定)<br/>または MagicDNS 名:8800 (bind = auto 時)<br/>または Tailscale Serve 経由 https"| server
    alerts --> webhook
```

配布物は `bun build --compile` の単一バイナリ1個のみです。

## ⚙️ 設定

設定ファイルの解決順序は `SABAKAN_PORTAL_CONFIG` 環境変数 → `./portal.toml` →
組み込み既定値です。テンプレートは [hosts/](hosts/README.md) にあります。

主な TOML 項目（詳細と例は `hosts/*.example.toml` のコメント参照）:

| 項目 | 既定値 | 内容 |
|---|---|---|
| `name` | （システムのホスト名） | ホスト名（表示名） |
| `port` | `8800` | ポート番号 |
| `bind` | `"127.0.0.1"` | バインド先。`"auto"` は Tailscale IP 自動検出の明示 opt-in（失敗時リトライ→`127.0.0.1` フォールバックをログ明示） |
| `root` | （ホームディレクトリ） | ファイル操作のルート |
| `services` | `[]` | 監視対象 systemd ユニット |
| `peers` | `[]` | 横断表示するピア（`name` / `host` / `port`）。host は MagicDNS 名推奨（例: `host-a.example-tailnet.ts.net`） |
| `links` | `[]` | サービスリンク（`name` / `url` / `info` / `desc`） |
| `deployTargets` | `[]`（無効） | デプロイ対象（`name` / `dir` / `protect[]`）。設定すること自体が opt-in |
| `deployDir` | `"./deploy"` | デプロイ用データの置き場所。本番例は `/var/lib/sabakan/portal/deploy` |
| `dataDir` | `"./data"` | 履歴・アラート・監査ログ（sqlite）の置き場所。本番例は `/var/lib/sabakan/portal` |
| `historyRetentionDays` | `7` | 履歴保持日数 |
| `allowedUsers` | `[]`（制限なし） | Tailscale Serve identity の許可リスト（任意） |
| `allowedHosts` | `[]` | Host / Origin 許可リストへの追加ホスト名 |
| `rebootCmd` | `"systemctl reboot"` | 再起動コマンド（`features.reboot` 有効時のみ使用） |
| `features.terminal` | `false` | Web ターミナル |
| `features.fileWrite` | `false` | ファイル書き込み・アップロード・作成・改名・削除 |
| `features.serviceActions` | `false` | systemd / pm2 サービスの start / stop / restart |
| `features.reboot` | `false` | サーバー再起動 |
| `features.deployRestore` | `false` | バックアップからのワンクリック復元 |
| `features.configEdit` | `false` | 設定 GUI からの `portal.toml` 書き込み |
| `features.bulkActions` | `false` | 全台一括操作（ピア API 経由） |
| `features.selfUpdate` | `false` | 自己アップデート（宣言済み URL + SHA-256 のみ） |
| `features.push` | `false` | Web Push 購読の受け付け |
| `guardChecks` | 無効 | 外部自己監視向けチェック宣言（設定 GUI の編集対象。portal は対処を実行しない） |
| `updateComponents` | `[]` | 自己アップデート対象（`name` / `url` / `sha256` / `installPath` / 任意で `restartCmd` / `verifyCmd` / `healthUrl` / `healthCmd`） |
| `updateArtifactsDir` | （未設定＝無効） | 更新アーティファクト配布ディレクトリ。設定すると配下ファイルを `/updates/<filename>` で読み取り専用配信（basename のみ・一覧なし・GET/HEAD のみ）。他台の `updateComponents` 取得元にできる |
| `deployTargets[].healthUrl` / `healthCmd` | （なし） | 反映後ヘルスチェック。失敗時は `autoRollback`（既定 `true`）で反映前へ自動復元 |
| `pushSubject` | `mailto:admin@example.com` | VAPID subject。運用時は自分の連絡先に変更してください |
| `guard.stateDir` | （未設定＝無効） | 自己監視ツールの状態ディレクトリ（`state.json` / `events.jsonl` / `guard.log`）。設定すること自体が opt-in |
| `guard.dryRun` / `guard.dryRunStateDir` | `false` / （未設定） | guard の dry-run は状態ファイルを書かないため、dry-run 中の宣言または dry-run 出力先の指定で「dry-run/未取得」を正しく表示する |
| `guard.staleAfterSec` | `900` | 最終実行がこの秒数より古ければ鮮度切れとして劣化表示 |
| `disk.paths` | （`root` のみ） | ディスク内訳の走査を許可するパス。走査は手動実行＋キャッシュ（`disk.cacheTtlSec` 既定600秒、`disk.timeoutMs` 既定15000） |
| `alerts` | `cpuPct=95, memPct=90, diskPct=90, cooldownMin=30, checkPeers=true` | しきい値アラート設定 |

環境変数で上書きできます（環境変数が優先）。秘密（Webhook URL）は環境変数のみです。
一覧は [.env.example](.env.example) も参照してください。

| 変数 | 対応する TOML 項目 |
|---|---|
| `SABAKAN_PORTAL_CONFIG` | 設定ファイルのパス |
| `SABAKAN_PORTAL_NAME` / `SABAKAN_PORTAL_PORT` / `SABAKAN_PORTAL_BIND`（旧 `SABAKAN_PORTAL_HOST` も可）/ `SABAKAN_PORTAL_ROOT` | `name` / `port` / `bind` / `root` |
| `SABAKAN_PORTAL_SERVICES` | `services`（カンマ区切り） |
| `SABAKAN_PORTAL_PEERS` | `peers`（`名前=host` のカンマ区切り） |
| `SABAKAN_PORTAL_REBOOT_CMD` | `rebootCmd` |
| `SABAKAN_PORTAL_DEPLOY_TARGETS` | `deployTargets`（`名前=dir::保護ファイル` のカンマ区切り） |
| `SABAKAN_PORTAL_DEPLOY_DIR` / `SABAKAN_PORTAL_DATA_DIR` | `deployDir` / `dataDir` |
| `SABAKAN_PORTAL_HISTORY_RETENTION_DAYS` | `historyRetentionDays` |
| `SABAKAN_PORTAL_ALLOWED_USERS` | `allowedUsers`（カンマ区切り） |
| `SABAKAN_PORTAL_ENABLE_TERMINAL` / `SABAKAN_PORTAL_ENABLE_FILE_WRITE` / `SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS` / `SABAKAN_PORTAL_ENABLE_REBOOT` / `SABAKAN_PORTAL_ENABLE_DEPLOY_RESTORE` / `SABAKAN_PORTAL_ENABLE_CONFIG_EDIT` / `SABAKAN_PORTAL_ENABLE_BULK_ACTIONS` / `SABAKAN_PORTAL_ENABLE_SELF_UPDATE` / `SABAKAN_PORTAL_ENABLE_PUSH` | `features.*`（`true` / `1` で有効化） |
| `SABAKAN_PORTAL_VAPID_PUBLIC_KEY` / `SABAKAN_PORTAL_VAPID_PRIVATE_KEY` / `SABAKAN_PORTAL_PUSH_SUBJECT` | Web Push の VAPID 鍵（base64url）と subject。未設定なら各台で生成し `dataDir/vapid.json`（0600）に保存 |
| `SABAKAN_PORTAL_GUARD_STATE_DIR` / `SABAKAN_PORTAL_GUARD_DRY_RUN_STATE_DIR` / `SABAKAN_PORTAL_GUARD_DRY_RUN` | `guard.stateDir` / `guard.dryRunStateDir` / `guard.dryRun` |
| `SABAKAN_PORTAL_DISK_PATHS` | `disk.paths`（カンマ区切り） |
| `SABAKAN_PORTAL_WEBHOOK_URL` | （TOML 項目なし。秘密のため環境変数のみ） |

## 📱 PWA / Web Push と HTTPS（Tailscale Serve）

Service Worker と Web Push はブラウザの仕様上 **Secure Context（HTTPS または
localhost）が必須**です。tailnet 内の `http://host:8800` ではホーム画面追加の
一部と Push が使えません（画面にも制約を表示します）。Tailscale Serve で
HTTPS 化すると使えるようになります:

```bash
# portal は 127.0.0.1:8800 で待ち受けたまま、Serve が tailnet 内 HTTPS を終端する
tailscale serve --bg http://127.0.0.1:8800
# https://<host>.<tailnet>.ts.net/ で開く (証明書は Tailscale が自動発行)
```

- Serve 経由では identity ヘッダが付くため、監査ログの行為者と
  `allowedUsers` 許可リストが有効になります。
- Push を使う場合はあわせて `features.push = true` を有効化し、
  管理ページから購読してください（購読は端末ごとの opt-in、既定は無効）。
- オフライン時はアプリシェルのみ表示され、API 応答はキャッシュしません。
  「切断・最終更新」表示でデータの古さが分かります。

## 🛠️ 開発

前提: Bun 1.4 系。貢献手順は [CONTRIBUTING.md](CONTRIBUTING.md) を参照してください。

```bash
bun install          # 依存インストール（bun.lock あり）
bun run dev          # バックエンド開発サーバー（--watch）
bun run dev:web      # フロントエンド開発サーバー（Vite）
```

`dev` と `dev:web` を両方起動すると、Vite 側から API へプロキシして開発できます。

```bash
bun run build        # フロントビルド + 埋め込み + bun build --compile
                     # → dist/sabakan-portal（linux-x64 単一バイナリ）
bun run build:host   # ホストのアーキテクチャ向けにコンパイル（開発機での確認用）
bun test             # テスト
bun run typecheck    # サーバー / Web 両方の型チェック
bash scripts/check-public.sh   # 個人インフラ情報が混入していないかチェック
```

CI（`.github/workflows/ci.yml`）は push / PR で型チェック・テスト・ビルド・
個人情報パターンチェック・gitleaks を行い、単一バイナリを成果物としてアップロードします。

## 🔁 旧版との違い（要点）

| 観点 | 旧版 | v2 |
|---|---|---|
| 実装 | Python 標準ライブラリのみ + 素の JS/CSS | TypeScript + Bun 単一バイナリ + React/Vite（埋め込み） |
| ピア解決 / バインド | IP ハードコード / 実機ユニット側の IP 指定 | MagicDNS 名 / 安全な既定値（`127.0.0.1`）＋ `bind = "auto"` の opt-in 自動検出 |
| 不要な既定ピア | 既定ピアがコードに残存 | 既定ピアは空。設定で明示したものだけ表示 |
| 危険な機能 | 常時有効 | features で opt-in（すべて既定 false）。デプロイは対象設定が opt-in |
| 設定 | 環境変数 + 実機の `links.json` | TOML テンプレート＋各ホストのローカル配置（実値はコミットしない）+ 環境変数上書き。秘密は環境変数のみ |
| 更新方式 | 3秒ポーリング | SSE push（鮮度・接続状態表示つき） |
| 履歴 / アラート / 監査 | なし | sqlite 履歴（7日）+ Webhook アラート + 監査ログ |
| セキュリティ | 認証なし、Origin/Host チェックなし | Origin/Host 許可リスト + CSRF ガード必須、Serve identity 任意対応、realpath 検証、本文/WS 上限 |
| UI | ダーク固定、レスポンシブなし | ダーク/ライト/システム、レスポンシブ、マルチホスト・ホーム |
| 配布 | 一式配置 | 単一バイナリ + 設定ファイル。systemd watchdog 対応 |

決定事項の変更点の全表と理由は [DESIGN.md](DESIGN.md) を参照してください。
