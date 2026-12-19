# 旧名称からの移行（server-portal / server-guard → sabakan）

server-portal と server-guard は **sabakan** モノレポに統合され、名称が変わりました。
このドキュメントは、並行稼働（旧版を止めずに新版を別ポート・dry-run で動かす状態）から
新名称への切替までの手順です。**切替は1台ずつ、確認しながら**行ってください。

## 改名対応表

| 項目 | 旧 | 新 |
|---|---|---|
| 製品名 | server-portal / server-guard | **sabakan**（UI・通知文面の既定値） |
| バイナリ | `server-portal` / `server-guard` | `sabakan-portal` / `sabakan-guard`（`/usr/local/bin/` 配置を推奨） |
| systemd ユニット | `server-portal.service` / `server-portal-v2.service`（並行用） | `sabakan-portal.service` / `sabakan-portal-parallel.service`（並行用） |
| systemd ユニット | `server-guard.service` / `server-guard.timer` | `sabakan-guard.service` / `sabakan-guard.timer` |
| 設定ディレクトリ | `/etc/server-portal/` / `/etc/server-guard/` | `/etc/sabakan/`（`portal.toml` / `guard.toml` は同名） |
| 環境変数ファイル | `/etc/server-portal/env` / `/etc/server-guard/env` | `/etc/sabakan/portal.env` / `/etc/sabakan/guard.env`（0600） |
| 状態・データ | `/var/lib/server-portal*` / `/var/lib/server-guard` | `/var/lib/sabakan/portal`（並行用は `portal-parallel`）/ `/var/lib/sabakan/guard`（dry-run 専用は `guard-dry-run`） |
| 環境変数 | `PORTAL_*` / `GUARD_*` | `SABAKAN_PORTAL_*` / `SABAKAN_GUARD_*` |

### 後方互換（移行期間中も壊れないもの）

- **旧環境変数名 `PORTAL_*` / `GUARD_*` は引き続き有効**です。新名が設定されて
  いれば新名を優先します。ユニットや env ファイルを書き換える前にバイナリだけを
  新版へ置換しても、旧設定のまま起動します。
- portal は自ユニット判定に旧名（`server-portal` / `server-portal-v2`）も含めるため、
  並行稼働中の旧ユニット名のままでも「自分自身は再起動のみ」の保護が効きます。
- 設定ファイル形式（`portal.toml` / `guard.toml`）と guard の状態形式
  （`state.json` / `events.jsonl`）は互換です。パスを書き換えるだけで移行できます。

## 前提: 並行稼働の状態

移行前の想定状態は次のとおりです（旧版は無変更で稼働継続）。

- 旧 portal が本番ポート（例: 8800）、新 portal が並行ポート（例: 8801）で稼働。
- 旧 guard が cron 等で対処・通知の主体、新 guard は `--dry-run` の timer で
  判定のみ並行稼働（対処・通知は無効）。
- 新バイナリの中身は sabakan 表記でも、ユニット名・設定パスは旧名のまま動きます。

## 切替手順（1台ずつ）

### 1. portal の切替

1. 新バイナリを配置し、並行ポートで表示・API・履歴蓄積を確認する
   （`/healthz`、ホーム、guard 表示、タイムライン、ログ横断検索、ディスク内訳、
   設定 GUI など）。
2. 設定を `/etc/sabakan/portal.toml` へコピーし、パス類（`dataDir` / `deployDir` /
   `[guard] stateDir` 等）を新パスへ書き換える。秘密情報は
   `/etc/sabakan/portal.env`（0600）へ移す。
3. データ（履歴 sqlite 等）を引き継ぐ場合は、並行インスタンスを止めてから
   `/var/lib/sabakan/portal` へコピーする（引き継がない場合は空で開始してよい）。
4. `sabakan-portal.service` を配置し、旧 portal と並行インスタンスを止めてから
   本番ポートで有効化する。ピア設定の自台ポートも本番ポートへ戻す。
5. 全台のピア表示が新版を指すことを確認する。旧ユニット・旧設定は
   ロールバック用にしばらく残す。

### 2. guard の切替

1. dry-run の判定が旧 guard と一致することを数日確認する
   （portal の guard 表示で dry-run 状態も確認できる）。
2. 設定を `/etc/sabakan/guard.toml` へコピーし、`stateDir`（と使う場合は
   `dryRunStateDir`）を新パスへ書き換える。秘密情報は
   `/etc/sabakan/guard.env`（0600）へ移す。
3. `sabakan-guard.service` / `sabakan-guard.timer` を配置する。
   この時点ではまだ `--dry-run` 付き（または `dryRun = true`）のままにする。
4. 旧 guard（cron 等）を止め、新 guard の dry-run を外す（通知のみ有効化）。
   通知の二重送信・欠落がないことを確認する。
5. 様子を見てから `actions.enabled = true` で対処を有効化する。
   **対処の有効化は通知の切替とは別の判断**として段階を分ける。

### 3. 後片付け

- 旧ユニットを `disable` し、旧設定・旧データ・旧バイナリを退避してから削除する。
- 環境変数名を新名（`SABAKAN_PORTAL_*` / `SABAKAN_GUARD_*`）へ書き換える
  （旧名でも動くため、急ぐ必要はない）。

## ロールバック

- portal: `sabakan-portal` を止め、旧ユニットを再有効化する。
  設定・データをコピーで移行していれば旧側は無傷で残っている。
- guard: `sabakan-guard.timer` を止め、旧 guard（cron 等）を再有効化する。
  対処を有効化した後でも、旧側の状態とは独立しているため戻せる。
  ただし対処の主体が二重にならないよう、どちらか一方だけを有効にすること。
