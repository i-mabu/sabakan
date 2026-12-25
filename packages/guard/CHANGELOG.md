# Changelog

## [Unreleased]

## 2.2.0

- sabakan モノレポへ統合し sabakan-guard に改名。通知の既定ユーザー名・
  フッターを sabakan 表記に統一。バイナリ名 `sabakan-guard`、
  ユニット `sabakan-guard.service` / `sabakan-guard.timer`、
  設定 `/etc/sabakan/guard.toml`、環境変数 `SABAKAN_GUARD_*`
  （旧 `GUARD_*` は後方互換として継続サポート、新名優先）。

## 2.1.0

- チェック種別を追加: `certificate`（TLS 接続またはファイルの証明書期限、
  `warnDays` 閾値）、`inode`（inode 使用率）、`listening-port`
  （期待ポートの LISTEN 有無、想定外ポート検知は任意設定）、
  `systemd-timer`（タイマー一覧・次回実行・起動先サービスの最終結果、
  失敗タイマー検知）。取得失敗は既存どおり unknown で、通知抑制・復旧・
  クールダウン・バックオフ・dry-run 非汚染も既存機構を適用。
  対処は `[checks.action]` の opt-in のみ（既定は通知のみ）
- 状態形式を後方互換に拡張（`version` は 1 のまま）: `state.json` に
  `host` / `dryRun` / `actionsEnabled` / `lastRunSummary` / チェック別
  スナップショット `checks`（構造化観測値付き）/ 最終対処情報を追加し、
  `events.jsonl` にも構造化 `data` を追加。ポータル等の読み手向け
- dry-run 専用の状態出力先 `dryRunStateDir`（環境変数
  `SABAKAN_GUARD_DRY_RUN_STATE_DIR`）を追加。本番状態を汚染せず dry-run 判定を
  読める。dry-run のロックを本番と分離し、本番状態の読み込みを
  read-only 化（破損ファイルの退避もしない）

## 2.0.0

- Bash 実装から TypeScript + Bun 単一バイナリへ全面書き換え
- 宣言型チェック設定（ロール分岐の廃止）: process / connection / resource /
  log-file / http / command
- 取得失敗を unknown として区別し、誤対処を防止
- 通知のクールダウン抑制と復旧通知、Webhook リトライ＋永続キュー
- ステータスボードを PATCH 編集方式に変更
- 対処の指数バックオフ、dry-run の状態非汚染、状態 JSON の原子的保存
- 検知間隔を systemd timer 1分間隔に短縮（cron 例も併記）
- 公開リポジトリ前提の汎用化（個人インフラ情報の一掃、安全な既定値）
