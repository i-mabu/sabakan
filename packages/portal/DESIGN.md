# 🧭 設計メモ v2 (DESIGN)

_全面刷新（案B）の技術選定・構成・セキュリティ・移行方針と、旧版決定事項からの変更点を記録する。_
_前提資料: 再設計提案書（監査・課題 P0–P2・案B §5・ロードマップ §6）、旧版 DESIGN.md / README.md。_

本書は公開リポジトリに置く前提で、特定の個人／組織のインフラ情報
（実ホスト名・tailnet 名・実 IP・具体的な運用対象名など）を含めない。
例示は `host-a` / `host-b`、`example.com`、`host-a.example-tailnet.ts.net`、
`100.64.0.x` のようなプレースホルダに留める。公開方針は §11 を参照。

## 1. 背景と目的

- 決定: UI 刷新と機能追加を主目的に、フレームワーク＋型付きバックエンドへ
  全面刷新する（案B）。提案書の推奨は案A（stdlib 維持）だったが、画面・機能を
  大きく増やす前提で案Bを選択した。
- 旧版の課題として、ピア IP とバインド IP がコード・実機設定に直書きされ、
  アドレスが変わると到達できなくなる構造だった。MagicDNS 名によるピア解決と、
  opt-in 時の起動時 IP 自動検出で構造的に解消する。
- 機能優先順位: 履歴グラフ、アラート通知（汎用 Webhook、Discord / Slack 形式）、
  マルチホスト・ホーム、Tailscale 状態、監査ログ。履歴は7日保持（設定可能）。
- UI: ダーク基調＋ライト / システム切替、レスポンシブ。
- 公開リポジトリとして第三者が導入できる形にするため、安全な既定値と
  危険機能の opt-in を設計の前提に置く（§5・§6・§11）。

### 外部の自己監視ツール（guard）との連携（任意・読み取り専用）

各ホストで別途動く自己監視ツール（プロセス停止検知・自動再起動・
リソース逼迫通知などを行うもの、以下 guard）とは、状態ファイル経由の
**読み取り専用連携**を実装した（`[guard] stateDir` 設定が opt-in、既定は無効）。

- portal 側は表示・履歴・通知基盤に徹し、検知・対処（自動再起動等）の
  実行主体は guard 側に置く。**portal に対処を二重実装しない。**
- 連携形式: 状態ディレクトリの `state.json`
  （`{ version:1, lastRunAt, incidents: { [checkId]: { status, consecutiveFailures,
  lastActionAt, lastDetail, ... } }, queue }`。queue は通知先 URL を含みうるため
  表示しない）と `events.jsonl`（1行1JSON: `at` / `kind` / `checkId` /
  `message` / `dryRun`）、`guard.log`（ログ検索対象）。
- guard の dry-run は状態ファイルを一切書かない。そのため「設定済みだが不在」は
  未取得として劣化表示し、`guard.dryRun` の宣言または `guard.dryRunStateDir`
  （dry-run 出力を別ディレクトリへ出す運用向け）で dry-run 中を明示できる。
  破損・鮮度切れ（`guard.staleAfterSec`）も劣化表示にし、本体は止めない。
- 横断表示はピア summary の guard 要約と `/api/v2/guard/all`（ピア API 経由、
  部分失敗は台ごとに表示）で行う。

## 2. 技術選定

### 採用: TypeScript + Bun 1.4 + React / Vite

| 要素 | 採用技術 | 用途 |
|---|---|---|
| ランタイム / サーバー | Bun 1.4（`Bun.serve`） | HTTP / SSE / WebSocket を1プロセスで提供 |
| DB | `bun:sqlite` | 履歴・アラート・監査ログ（WAL） |
| PTY | `Bun.Terminal` | Web ターミナル（実行ユーザーのログインシェル） |
| 配布 | `bun build --compile` | フロント成果物を埋め込んだ単一バイナリ。ランタイム依存ゼロ |
| フロント | React + Vite + TypeScript | コンポーネント化、型付き API クライアント |
| 型共有 | `src/shared/types.ts` | バックエンド / フロント共通の API 型（正本） |

選定軸は「配布先サーバー（Linux、systemd 任意）への配布の単純さ」と
「開発環境で使える道具立て」。単一バイナリ配布ができ、HTTP・sqlite・PTY・
WebSocket を標準機能でまかなえる Bun が最も素直だった。配布先にはランタイムの
インストールが不要で、「置くだけで動く」を単一バイナリ＋設定ファイルという形で
維持できる。TypeScript により API 型をフロントと共有でき、全面書き換えで最も
事故りやすい「API 形状のずれ」をコンパイル時に検出できる。

### 代替案との比較（短評）

| 案 | 評価 |
|---|---|
| FastAPI（Python）+ React | 旧版の Python 資産（デプロイ ZIP 検査等）を移植しやすいが、配布先に Python 実行環境＋依存パッケージの導入・更新が必要になり、「置くだけ」が崩れる。PTY / WS は追加ライブラリ依存。単一バイナリ化（PyInstaller 等）は不安定で不採用。 |
| Node.js + React | エコシステムは最大だが、sqlite・PTY（node-pty はネイティブビルド）・単一バイナリ化（SEA は制約が多い）がいずれも追加依存になる。配布は `node_modules` 同梱か Docker 前提になり、複数台配布が重くなる。 |
| Go / Rust + React | 単一バイナリ配布としては理想的だが、開発環境にツールチェーンが無く、導入から始めるコストと学習曲線が主目的（UI 刷新・機能追加）を圧迫する。 |
| 案A: stdlib + 素 JS 維持 | 提案書の推奨。配布は最単純だが、画面・状態管理の規模拡大に対して素 JS の規約維持が弱く、決定により案Bを採用。 |

### 受け入れたコスト

- ビルド工程（Vite + 埋め込み + compile）と依存更新の追随が恒常コストになる。
  CI でビルドして成果物を配布し、手元ビルドとの差異を無くす。
- 全面書き換えのため、ターミナル（WS/PTY）・デプロイ ZIP 検査など実績ある部分の
  再実装・再検証が必須。旧版テスト資産の観点（ZIP 検査・保護・バックアップ、
  WS フレーム、ファイル CRUD）を新テストへ移植する。
- Bun 固有 API（`bun:sqlite` / `Bun.Terminal`）への依存。将来の移行時は
  この2点と `Bun.serve` が置換対象になることを明記しておく。

## 3. 構成

```mermaid
flowchart TB
    browser["ブラウザ<br/>(信頼できるネットワーク内の端末。推奨: Tailscale 参加端末)"]
    subgraph portal["sabakan-portal バイナリ (Bun、systemd 任意、WatchdogSec=30)"]
        config["設定<br/>/etc/sabakan/portal.toml + 環境変数上書き"]
        bind["バインド<br/>既定 127.0.0.1。bind=auto は opt-in で<br/>tailscale ip -4 検出、リトライ後に<br/>127.0.0.1 フォールバックを明示"]
        api["API<br/>/api/v2 配下 (JSON)"]
        sse["SSE<br/>/api/v2/events"]
        ws["WebSocket<br/>ターミナル PTY 中継<br/>(features.terminal 有効時のみ、Origin 検証必須)"]
        db[("履歴/監査<br/>bun:sqlite (dataDir 配下、WAL)")]
        alerts["アラート<br/>しきい値評価"]
        peers["ピア<br/>他ホストのサマリーを並行取得 (MagicDNS 名解決)"]
        updates["更新アーティファクト配布<br/>/updates/ (updateArtifactsDir 設定時のみ)"]
        static["静的配信<br/>React ビルド成果物を埋め込み"]
    end
    webhook["Webhook<br/>(汎用 / Discord / Slack 形式)"]
    browser -->|"http://127.0.0.1:8800 (既定)<br/>または MagicDNS 名:8800 (bind = auto 時、<br/>Origin/Host 許可リスト + CSRF ガード)<br/>または Tailscale Serve 経由 https"| api
    alerts --> webhook
```

モジュール分離の方針: 設定・メトリクス・サービス・ファイル・デプロイ・
履歴・アラート・監査・セキュリティ（ガード）は責務ごとに分ける。
外部の自己監視ツール（guard）とは状態ファイルの読み取り専用連携（§1）で接続する。

特定環境向けの機能（Tailscale 状態表示、systemd / pm2 連携、apt 更新表示、
Webhook 通知）はすべて任意機能として切り分け、無い環境でも本体が動作する
（README「任意機能」参照）。

## 4. API 概要

- ベースパスは `/api/v2`。型の正本は `src/shared/types.ts`（本書は概要のみ）。
- エラーは常に `{ "error": string }` ＋ HTTP ステータス（旧版の形式を踏襲）。
- ヘルスチェック用に軽量な `/healthz` を持つ（旧版は重い `/api/status` しか無かった）。
- 主なリソース群:
  - メタ / 状態: ホスト名・バージョン・リンク・ピア設定・identity・機能フラグ、
    システム状態（CPU / メモリ / スワップ / ディスク / ネット / プロセス上位）
  - サービス: systemd / pm2 一覧と start / stop / restart（opt-in）、apt 更新情報、再起動（opt-in）
  - ピア: マルチホスト・サマリー（生死・CPU / メモリ / ディスク・サービス異常数・有効アラート数）
  - 履歴: 分粒度ポイント列（範囲指定）
  - アラート: 有効アラートと直近履歴
  - Tailscale: 自ホスト / ピア状態（オンライン、direct / relay、鍵期限）
  - 監査: 操作ログ一覧
  - ログ: 供給元一覧（pm2 / journal / file / guard）と末尾取得、全台横断検索
    （`/logs/search` 自台、`/logs/search/all` ピア経由・部分失敗表示・
    `format=text` ダウンロード）、SSE follow（`/logs/follow`、他台は中継）、
    ダウンロード（`/logs/download`）。検索は件数・走査行数・タイムアウト上限付き
  - guard: 自台状態（`/guard`）と全台分（`/guard/all`）。未設定時は disabled
  - タイムライン: メトリクス超過区間・guard・デプロイ・監査・アラートの統合
    （`/timeline?from&to&kinds&limit`、部分失敗は errors に明示）
  - ディスク: マウント別使用率・inode とキャッシュ済み走査結果（`/disk`）、
    手動走査（`POST /disk/scan`、対象は `disk.paths` 配下のみ・監査記録）
  - ファイル: 一覧・読み取り・ダウンロード（既定可）、保存・作成・改名・削除・アップロード（opt-in）
  - デプロイ: 対象一覧・ZIP 検査・反映・破棄・バックアップ一覧（対象設定が opt-in）
  - SSE: `/api/v2/events`（`hello` / `status` / `services` / `peers` / `alert`）
- 変更系リクエスト（POST 等）は CSRF ガード（§5）を満たさないと拒否される。
- 無効化された機能（features が false）のエンドポイントは拒否され、
  UI 側でも操作入口を出さない／無効表示にする。

## 5. セキュリティ設計

前提は「信頼できるネットワーク内でのみ到達可能」であり、推奨構成は
Tailscale ネットワーク内運用（公開 IF にはバインドしない）。
**認証は無く、到達可能性そのものが認可である。** 公開ネットワークに
晒す運用は想定しない（README・SECURITY.md に明記）。

そのうえで、旧版の P0 課題「ブラウザ経由で前提が崩れる」
（悪意あるページからの WebSocket 接続によるシェル操作、単純リクエストによる
CSRF、DNS リバインディング）を、認証追加とは別に塞ぐ。
あわせて、第三者が誤って危険な状態で起動しないよう、安全な既定値と
危険機能の opt-in を徹底する。

### 安全な既定値と opt-in

| 項目 | 既定値 | opt-in 方法 |
|---|---|---|
| `bind` | `127.0.0.1`（ローカルホストのみ） | `bind = "auto"`（Tailscale IP 自動検出の明示 opt-in）、または明示的なアドレス指定 |
| `peers` | 空 | `[[peers]]` を設定 |
| `root`（ファイル操作ルート） | 実行ユーザーのホームディレクトリ | `root = "/"` 等を明示設定 |
| `features.terminal` | `false` | `[features]` または `SABAKAN_PORTAL_ENABLE_TERMINAL` |
| `features.fileWrite` | `false`（閲覧・ダウンロードは可） | `[features]` または `SABAKAN_PORTAL_ENABLE_FILE_WRITE` |
| `features.serviceActions` | `false` | `[features]` または `SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS` |
| `features.reboot` | `false` | `[features]` または `SABAKAN_PORTAL_ENABLE_REBOOT` |
| デプロイ | 無効（対象なし） | `deployTargets` を設定すること自体が opt-in |

### ブラウザ経由攻撃への対策

| 対策 | 内容 |
|---|---|
| Host 許可リスト | `Host` ヘッダが許可リスト（自ホスト名・MagicDNS 名・バインド IP・localhost 系・`allowedHosts` 追加分）以外なら拒否。DNS リバインディング対策。 |
| Origin 許可リスト | `Origin` がある場合は許可リストと一致必須。WebSocket アップグレード時も同様に検証（WS は CORS の制約を受けないため必須）。 |
| CSRF ガード | 変更系リクエストにカスタムヘッダ `X-Portal-Request` を必須化。単純リクエストでは付けられず、プリフライトを伴うクロスオリジン送信は Origin 検証で落ちる。 |
| Tailscale Serve identity | Serve 経由時に付く identity ヘッダ（ログイン名等）があれば監査ログの行為者として記録。`allowedUsers` が空でなければ許可リストとして照合する。直接アクセス（identity なし）でも壊れない（ネットワーク境界で許可）。identity ヘッダは Serve が付与するものであり、直接アクセス時にクライアントが偽装しうる点に注意し、許可リストを厳密な認証として扱わない。厳密化する場合は Serve 経由のみに絞る運用（ループバックバインド等）を別途設計する。 |
| realpath 検証 | 静的配信は埋め込み資産のホワイトリスト方式とし、ファイル操作・デプロイ展開は symlink を解決した実パスがルート配下にあることを検証する。`root = "/"` 運用では実害は小さいが、root を絞った場合にも効く。 |
| 本文 / WS 上限 | リクエスト本文・JSON・アップロード・WebSocket メッセージに上限を設け、超過は読み切る前に拒否する。編集 2MiB / アップロード 200MiB の上限は旧版を踏襲。 |
| 秘密の分離 | Webhook URL 等の秘密は環境変数のみ（`/etc/sabakan/portal.env`、0600）。設定ファイルやリポジトリには書かない。 |
| 監査ログ | 変更系操作とターミナル開始/終了を記録し、「誰が・いつ・何を」を追えるようにする（§7）。 |

残る前提リスク: 信頼できるネットワーク（例: tailnet）に参加した端末からは、
identity 許可リスト未設定時は実行ユーザー相当（root 実行時は root 相当）の
操作が可能。これは「認証はネットワーク参加で代用」という決定の延長であり、
変更する場合は Serve 必須化などを別途判断する。
root 実行の危険性は README / SECURITY.md に明記し、監視・閲覧のみなら
一般ユーザー実行と features 最小化を推奨する。

## 6. 設定設計

- ホストごとの設定は、リポジトリのテンプレート `hosts/*.example.toml` を
  コピーして実値を書き、各ホストのローカル `/etc/sabakan/portal.toml`
  へ配置する（`hosts/README.md`）。**実値ファイルはリポジトリに置かない**
  （`hosts/*.toml` は `.gitignore` 対象、`*.example.toml` のみ管理）。
- 解決順序: `SABAKAN_PORTAL_CONFIG` → `./portal.toml` → 組み込み既定値。
  設定ファイル無しでも安全な既定値で起動できる。
  TOML 項目: `name`（既定はシステムのホスト名）/ `port`（8800）/
  `bind`（既定 `"127.0.0.1"`）/ `root`（既定はホームディレクトリ）/
  `services[]` / `peers[{name,host,port}]`（既定は空）/
  `links[{name,url,info,desc}]` / `deployTargets[{name,dir,protect[]}]`
  （既定は空＝デプロイ無効）/ `deployDir` / `dataDir`（`"./data"`）/
  `historyRetentionDays`（7）/ `allowedUsers[]` / `allowedHosts[]` /
  `rebootCmd` / `features{terminal,fileWrite,serviceActions,reboot}`
  （すべて既定 `false`）/ `alerts{cpuPct,memPct,diskPct,cooldownMin,checkPeers}`。
- 環境変数上書き（優先）: `SABAKAN_PORTAL_NAME` / `SABAKAN_PORTAL_PORT` / `SABAKAN_PORTAL_BIND`
  （旧 `SABAKAN_PORTAL_HOST` も可）/ `SABAKAN_PORTAL_ROOT` / `SABAKAN_PORTAL_SERVICES` /
  `SABAKAN_PORTAL_PEERS`（`名前=host`）/ `SABAKAN_PORTAL_REBOOT_CMD` /
  `SABAKAN_PORTAL_DEPLOY_TARGETS`（`名前=dir::保護`）/ `SABAKAN_PORTAL_DEPLOY_DIR` /
  `SABAKAN_PORTAL_DATA_DIR` / `SABAKAN_PORTAL_HISTORY_RETENTION_DAYS` / `SABAKAN_PORTAL_ALLOWED_USERS` /
  `SABAKAN_PORTAL_ENABLE_TERMINAL` / `SABAKAN_PORTAL_ENABLE_FILE_WRITE` /
  `SABAKAN_PORTAL_ENABLE_SERVICE_ACTIONS` / `SABAKAN_PORTAL_ENABLE_REBOOT`。
  秘密の `SABAKAN_PORTAL_WEBHOOK_URL` は環境変数のみ（`.env.example` 参照）。
- テンプレートは2種: `host-a.example.toml`（Tailscale 内運用の推奨例。
  `bind = "auto"`、features 全有効、`root = "/"`、peers に
  host-a / host-b / host-c の MagicDNS 例、links 例は example.com）と
  `host-b.example.toml`（最小構成例。安全側の既定値中心、features 一部のみ）。
- バインド `auto`: 明示 opt-in 時のみ、起動時に `tailscale ip -4` で
  自ホストの Tailscale IP を検出する。tailscaled 起動直後で IP 未割当の場合に
  備えてリトライし、最終的に検出できなければ `127.0.0.1` にフォールバックして、
  その旨をログに明示する（無言で死なない）。`0.0.0.0` バインドは公開 IF にも
  開くため既定にも推奨にもしない。
- 本番例の `dataDir` は `/var/lib/sabakan/portal` とし、systemd ユニットの
  `StateDirectory=sabakan/portal` と整合させる。並行稼働用ユニットは
  `SABAKAN_PORTAL_PORT=8801` と別 `dataDir` / `deployDir` を環境変数で上書きする。

## 7. 履歴 / アラート / 監査の設計

### 履歴

- メトリクスサンプラ（固定周期）の値を1分粒度に集計し、`bun:sqlite`（WAL）に保存する。
  項目は CPU / メモリ / ディスク使用率、ネットワーク速度、load1。
- 保持は既定7日（`historyRetentionDays` で設定可能）。期限切れは定期削除し、
  DB 肥大を防ぐ。保存先は `dataDir` 配下。
- UI はスパークライン（直近1時間）と詳細グラフ（24時間〜保持期間）で表示する。

### アラート

- 評価対象: CPU / メモリ / ディスクのしきい値（`alerts` 設定）、サービス failed、
  ピア到達不可（`checkPeers`）。
- 同一ルールの再通知は `cooldownMin` で抑止し、回復時には復旧通知を送る。
- 通知は汎用 Webhook。URL から Discord / Slack 形式を判定してペイロードを合わせる。
  URL は環境変数 `SABAKAN_PORTAL_WEBHOOK_URL` のみ（秘密）。未設定時は通知せず、画面と履歴にのみ残す。
- アラート履歴（発生・レベル・値・通知有無）を DB に残し、画面で確認できる。

### 監査

- 変更系操作（サービス操作・再起動・ファイル操作・デプロイ反映等）と
  ターミナルセッション開始/終了を、時刻・行為者・操作・詳細・成否で記録する。
- 行為者は Tailscale Serve identity があればそのログイン名、無ければ送信元 IP。
- 履歴と同じ DB に保存し、保持期間で定期削除する。画面で一覧表示する。

## 8. 旧版決定事項からの変更点

| 旧版の決定 / 前提 | v2 | 理由 |
|---|---|---|
| 認証なし（追加も削除もしない） | 認証は引き続き必須にしないが、Serve identity があれば記録し、`allowedUsers` による任意許可リストに対応。Origin/Host/CSRF ガードは必須化 | ブラウザ経由のシェル到達・CSRF（P0）は認証とは別に塞ぐ必要がある。identity は監査の行為者特定にも効く |
| ピア / バインドは IP 固定（コード内既定＋実機ユニット） | 安全な既定値（`127.0.0.1`、peers 空、root はホーム）＋ MagicDNS 名 / `bind = "auto"` の opt-in 自動検出（リトライ、127.0.0.1 フォールバック明示） | アドレス変更への耐性（P0）。第三者が誤って公開状態で起動しないため |
| 不要な既定ピアを peers 既定に維持 | 既定ピアは空（完全削除） | 常時到達不可表示と無駄な接続試行を無くす。公開リポジトリに実インフラ情報を置かない |
| 危険な機能が常時有効 | `[features]` で opt-in（すべて既定 false）。デプロイは対象設定が opt-in | 最小権限。必要なホストで必要な機能だけ開く |
| 標準ライブラリのみ・単一プロセス維持 | Bun 単一バイナリ（ランタイム依存ゼロ）+ React/Vite 埋め込み | 案B決定。配布単純さは単一バイナリで維持し、UI・型の恩恵を得る |
| 素の JS/CSS、ダーク固定 | React コンポーネント、ダーク/ライト/システム、レスポンシブ | UI 刷新が主目的。モバイル利用と保守性 |
| 3秒ポーリング（鮮度不明） | SSE push＋最終更新時刻・接続状態表示 | 無駄な取得と「古い値か分からない」問題の解消 |
| 設定は環境変数のみ＋実機 links.json | TOML テンプレート＋各ホストのローカル配置（実値はコミットしない）+ 環境変数上書き。秘密は環境変数のみ | ホスト別差分の再現性と、公開リポジトリに実値を置かないことの両立 |
| 履歴・アラート・監査なし | sqlite 履歴7日、Webhook アラート、監査ログ | 機能追加の優先項目。障害振り返りと操作追跡 |
| ヘルスチェックなし、watchdog なし | `/healthz`、systemd `WatchdogSec=30` | ハング・サンプラ死亡の検知 |
| xterm vendored ファイルを静的配置 | npm 依存としてビルドに取り込み | 更新手順をパッケージマネージャに寄せる |
| バージョン 1.0.0 | 2.0.0 | 全面刷新のためメジャー更新 |

維持するもの: 信頼できるネットワーク内のみ到達可能という前提、エラー形式
`{ error: string }`、編集 2MiB / アップロード 200MiB 上限、デプロイの保護対象と
バックアップ5件、固定周期サンプリングによるレート計算。

## 9. 移行 / ロールバック

新旧並行稼働でホストごとに移行する。全ホストを同時に止める必要はない。
詳細チェックリストは `docs/migration-checklist.md`。
公開リポジトリ化に伴う前提（新規リポジトリとして出すこと）は §11 を参照。

### ホストごとの手順

1. **事前確認**: MagicDNS の有効化と各ホストの正式名（例:
   `host-a.example-tailnet.ts.net`）、現行ユニットの設定、実 `services` /
   `deployTargets` / `links` を実機で確認する。テンプレートをコピーして
   実値を書き、ローカル配置用ファイルを用意する（コミットしない）。
   有効化する features を必要最小限に決める。
2. **バイナリ配置**: CI 成果物（または `bun run build`）の単一バイナリを
   `/usr/local/bin/sabakan-portal` へ配置。設定を `/etc/sabakan/portal.toml`、
   必要なら秘密を `/etc/sabakan/portal.env`（0600）へ配置。
3. **8801 並行起動**: `deploy/sabakan-portal.service` を配置して起動。
   旧版（8800）はそのまま稼働させる。
4. **確認**: `/healthz`、画面表示、マルチホスト・ホーム、履歴蓄積、アラート疎通
   （Webhook 設定時）、有効化した features（ターミナル、ファイル書き込み等）、
   ログ、デプロイ対象表示を確認する。
   並行期間中、デプロイ反映・サービス操作・再起動を新旧両方から行わない。
5. **8800 切替**: 旧ユニットファイルを退避し、`deploy/sabakan-portal.service` を
   `sabakan-portal.service` として配置。旧版と並行用ユニットを停止し、新版を 8800 で起動。
   peers のポート指定は 8800 のまま（切替前は旧版、切替後は新版を指す）。
6. **旧版停止・後片付け**: 動作確認後、並行用ユニットを無効化する。
   旧版ディレクトリと退避した旧ユニットは、安定稼働を確認するまで残す。

### ロールバック

- 新版ユニット（`sabakan-portal.service`）を停止し、退避した旧ユニットファイルを
  戻して再有効化・起動する。旧版の設置場所・データには触れていないため、
  これだけで旧版 8800 に戻る。
- 新版のデータ（`/var/lib/sabakan/portal` 等）は残しても旧版に影響しない。
  再移行時はそのまま再利用できる。

### peers 新旧混在時の互換フォールバック

移行期間中はホストごとに新旧が混在する。ピアサマリー取得は新 API を優先し、
応答が旧版形式（旧 `/api/status` 相当）であれば旧形式からサマリーを組み立てる
フォールバックを持つ。これにより、未移行ホストもマルチホスト・ホームに表示され続け、
全ホスト一斉切替を不要にする。旧版側から見た新版ホストは、旧版が取得する状態 API の
互換範囲で表示される（表示が欠ける場合は移行完了まで許容し、ホストの順序を工夫する）。

## 10. 未実装範囲と残リスク

### 未実装（後続フェーズ）

- ファイル強化（ドラッグ＆ドロップ進捗、プレビュー、zip 作成・展開、ゴミ箱、
  エディタの行番号・シンタックス・未保存警告）。
- ターミナル複数セッション / タブ、再接続時のセッション維持。
- サービス詳細、systemd タイマー一覧、
  リンク死活チェック。
- apt 更新の実行（root 一括更新は高リスクのため最後。実行ログ・再起動要否とセットで要判断）。
- guard 連携の拡張（対処の手動実行・設定編集等）。現状は読み取り専用表示までで、
  検知・対処の実行主体は guard 側に置き、portal 側に二重実装しない（§1）。

### 残リスク

- **実機未確認事項**（MagicDNS 名、現行ユニット設定、services / deployTargets 実値、
  通知先）が移行時の手戻り要因。チェックリストの事前確認で潰す。
- **全面書き換えの退行リスク**: 特にデプロイ保護・PTY/WS 処理。旧版テスト観点の
  移植と、8801 並行稼働での実機確認を切替条件とする。
- **identity 偽装**: 直接アクセス時は identity ヘッダを偽装しうるため、
  `allowedUsers` は厳密な認証ではない（§5）。厳密化は Serve 必須化の判断待ち。
- **信頼できるネットワーク内の信頼前提**: 参加端末からは実行ユーザー相当
  （root 実行時は root 相当）の操作が可能。端末の侵害がそのまま全ホストの
  侵害になる点は変わらない。features の最小化と一般ユーザー実行で緩和する。
- **sqlite の肥大・破損**: WAL＋保持期間削除で抑えるが、ディスク逼迫時の
  書き込み失敗で履歴・監査が欠ける可能性は残る（本体機能は継続させる）。
- **Webhook 誤爆 / 通知漏れ**: クールダウンで抑止するが、しきい値調整は
  実運用の履歴を見てから行う。並行稼働中は通知元が新版のみである点に注意。
- **Bun 固有 API 依存**: `bun:sqlite` / `Bun.Terminal` / `Bun.serve` の仕様変更・
  不具合の影響を受ける。バージョンは 1.4 系に固定し、更新時は CI と並行稼働で確認する。

## 11. 公開リポジトリ化

v2 は公開リポジトリとして出せる設計にする。ただし、**既存のプライベート
リポジトリをそのまま公開化してはならない**。

### なぜそのまま公開化できないか

- 既存プライベートリポジトリの履歴には、実 IP アドレス・実ホスト名・tailnet 名・
  運用対象の具体名など、個人／組織のインフラ情報が含まれている。
- 現在の作業ツリーからそれらを除去しても、過去のコミット・タグ・ブランチから
  参照できてしまう。履歴の書き換え（filter-repo 等）は漏れやすく、
  既に複製された履歴までは取り消せない。

### 公開の前提

- 公開は、**履歴を引き継がない新規リポジトリ**（または orphan ブランチ）として
  v2 を出す。初期コミットは汎用化済みの作業ツリーのみから作る。
- 既存プライベートリポジトリは公開せず、必要なら参照用にプライベートのまま残す。
  新規リポジトリへは履歴・Issue・PR の本文も引き継がない（インフラ情報の混入防止）。
- ホストごとの実値設定は公開リポジトリに置かず、各ホストのローカル配置とする
  （§6）。公開側には `hosts/*.example.toml` テンプレートのみを置く。
- 安全な既定値と危険機能の opt-in（§5）を公開版の前提とする。
  第三者が既定のまま起動しても、公開ネットワークに晒れたり危険な操作が
  開いたりしない状態を保つ。

### 公開前チェックリスト

公開（新規リポジトリ作成・初回 push）の前に、以下をすべて確認する。

- [ ] `bash scripts/check-public.sh` を実行し、個人インフラ情報パターンが
      0 件であることを確認した（CI でも実行される）
- [ ] gitleaks を実行し、秘密情報の混入が無いことを確認した（CI の gitleaks ジョブ）
- [ ] 設定例（`hosts/*.example.toml`、`.env.example`、`deploy/env.example`）に
      実値（実ホスト名・tailnet 名・実 IP・実 URL・秘密）が含まれていない
      （例示は `host-a` / `example.com` / `host-a.example-tailnet.ts.net` /
      `100.64.0.x` 等のプレースホルダのみ）
- [ ] ドキュメント（README / DESIGN / docs）から、特定環境の前提・固有名・
      個別インシデントの経緯が除去・汎用化されている
- [ ] コード内の既定値が安全側である（bind `127.0.0.1`、peers 空、
      root はホームディレクトリ、features すべて false、デプロイは対象設定が opt-in）
- [ ] `LICENSE`（MIT）が置かれている
- [x] `SECURITY.md` の脆弱性報告先を GitHub Private Vulnerability Reporting に実体化した
      （または GitHub Security Advisories を有効化した）
- [ ] `CONTRIBUTING.md` が置かれ、個人情報をコミットしない注意と
      `scripts/check-public.sh` 実行が案内されている
- [ ] 新規リポジトリの初期コミットに、旧履歴・実値設定ファイル・秘密ファイルが
      含まれていない（`git log` / `git ls-files` で確認）
- [ ] リポジトリの説明文・トピック等にもインフラ情報を書いていない

公開後も、CI の `scripts/check-public.sh` と gitleaks で混入を継続的に検出する。

## 12. 便利機能（デプロイ強化 / 設定 GUI / 一括操作 / 自己アップデート / PWA）

いずれも危険側は features の opt-in（既定 false）で、確認モーダルと監査記録を伴う。

- **デプロイ差分プレビュー**: ステージング ZIP と配置先を SHA-256 比較し、
  追加/変更/同一/保護対象（上書きしない）/ZIP に無く残るものを表示する。
  反映は従来どおり上書きのみで削除は行わない（削除 0 件と明示する）。
- **ワンクリック復元**（`features.deployRestore`）: tar.gz バックアップを安全に
  パース（`../`・絶対パス・hardlink・デバイス拒否、チェックサム検証）し、
  保護対象（`.env` 等）は現在値を維持したまま同期する（バックアップに無い
  非保護ファイルは削除）。復元直前の安全バックアップを必ず作る。
- **反映後ヘルスチェック**: 対象ごとに `healthUrl`（2xx）/ `healthCmd`（終了コード 0）、
  `healthTimeoutMs` / `healthRetries` を宣言できる。失敗時は
  `autoRollback`（既定 true）で反映前バックアップへ自動復元して再起動する。
  復元時も同様に安全バックアップへ戻す。
- **設定 GUI**（`features.configEdit`）: 編集対象は許可リスト
  （監視サービス / アラート閾値 / `[guardChecks]` / features / 履歴保持日数）のみ。
  未知キー・秘密キーは拒否し、既存ファイルに混入した秘密は保存時に除去する。
  全体を `buildConfig` で再検証してから、バックアップ → 一時ファイル → rename で
  原子的に置換する（コメントは保持されない）。監視サービスとアラート閾値は
  即時反映、features / guardChecks / 履歴保持日数は再起動後（features の
  即時有効化は安全側に倒して行わない）。環境変数で上書き中の項目は明示する。
  `[guardChecks]` は外部自己監視向け宣言であり、状態連携の `[guard]` とは別。
  portal 自体は対処を実行しない。
- **全台一括操作**（`features.bulkActions`）: apt 更新確認とサービス
  start/stop/restart を、設定済み peers + 自台の範囲でピア API 経由実行する
  （任意 URL 不可）。ピア側でも CSRF/Origin ガードと features ゲートが効く。
  台ごとのタイムアウトと部分失敗表示、対象・操作の明示確認を必須とする。
- **自己アップデート**（`features.selfUpdate`）: `[[updateComponents]]` に宣言した
  取得元 URL（https 必須、loopback のみ http 可）と SHA-256 のみを受け付ける。
  リクエストからはコンポーネント名と対象ホストしか受け付けない。
  取得 → ハッシュ検証（不一致拒否）→ 別名配置（`.new-*`）→ 検証コマンド（任意）→
  旧バイナリを `.prev` に保持して rename 切替 → 再起動 → ヘルスチェック →
  失敗時は `.prev` へ戻す。自プロセスが再起動対象の場合は切り離した
  補助スクリプトが再起動・確認・戻しを担う。全台配布でも各台が自台宣言の
  取得元から取得する（任意バイナリの押し込みはできない）。
  取得元は公開 URL（GitHub Releases 等）のほか、`updateArtifactsDir` を
  設定した portal 自身の `/updates/<filename>` 配布でもよい（既定は未設定で
  無効、basename のみ・realpath 検証・一覧なし・GET/HEAD のみ）。
  プライベートネットワーク内で配布を完結させ、公開化後に宣言 URL を
  Releases へ切り替える運用を想定する。配布側の改ざんは取得側の
  SHA-256 検証で検出されるため、配布経路自体への信頼は不要。
- **PWA / Web Push**（`features.push`）: manifest + Service Worker。
  API / SSE / healthz はキャッシュせず、シェルとハッシュ付きアセットのみ
  キャッシュする（鮮度表示を壊さない）。Web Push は VAPID + RFC 8291
  （aes128gcm）を外部依存なしで実装。鍵は各台ローカル生成し、
  環境変数か `dataDir/vapid.json`（0600）のみに置く。購読は sqlite 保存、
  失効（404/410）で削除、アラート発火時に送信する。
  **HTTPS でない環境では Push / SW は使えない**（Secure Context 必須）。
  Tailscale Serve による HTTPS 化手順を README に明記する。
