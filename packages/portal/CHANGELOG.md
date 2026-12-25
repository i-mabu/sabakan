# Changelog

## [Unreleased]

## 2.1.0

- sabakan モノレポへ統合し sabakan-portal に改名。UI タイトル・ブランド・
  通知文面の既定値を sabakan 表記に統一。バイナリ名 `sabakan-portal`、
  ユニット `sabakan-portal.service`（並行用 `sabakan-portal-parallel.service`）、
  設定 `/etc/sabakan/portal.toml`、環境変数 `SABAKAN_PORTAL_*`
  （旧 `PORTAL_*` は後方互換として継続サポート、新名優先）。
  自ユニット判定は旧名も含めるため、並行稼働中の旧ユニット名でも保護が効く。
  アイコンを SVG 化（バイナリ資産なしで配布可能に）。
- デプロイ差分プレビュー（追加/変更/同一/保護対象/残るファイル、SHA-256 比較）、
  バックアップ一覧からのワンクリック復元（`features.deployRestore`、安全バックアップ付き）、
  反映後ヘルスチェック（`healthUrl` / `healthCmd`）と失敗時の自動ロールバック。
  API: `GET /api/v2/deploy/diff`, `POST /api/v2/deploy/restore`。
- 設定 GUI（`features.configEdit`）: 監視サービス・アラート閾値・guard チェック宣言
  （`[guardChecks]`）・features の編集。検証・バックアップ・原子的保存、
  秘密（Webhook URL）は表示・保存しない。即時反映/再起動要否を明示。
  API: `GET/POST /api/v2/settings`。
- 全台一括操作（`features.bulkActions`）: apt 更新確認 / サービス操作を
  ピア API 経由で実行し部分失敗を一覧表示。API: `POST /api/v2/bulk`。
- 自己アップデート（`features.selfUpdate`）: `[[updateComponents]]` の宣言済み
  URL + SHA-256 検証、別名配置→検証→切替→ヘルスチェック→失敗時自動復元、
  旧バイナリ `.prev` 保持、全台配布。
  API: `GET /api/v2/self-update`, `POST /api/v2/self-update/{apply,rollback,distribute}`。
- PWA（manifest / Service Worker / ホーム画面追加、API はキャッシュしない）と
  Web Push（`features.push`、VAPID 鍵は各台ローカル生成・0600 ファイル、
  購読 opt-in）。HTTPS でない環境では Push 不可（Tailscale Serve 手順を README に記載）。
  API: `GET /api/v2/push`, `POST /api/v2/push/{subscribe,unsubscribe,test}`。

## Unreleased

- 自己監視（guard）状態表示: `[guard] stateDir` 設定時のみ、ホームに各台の
  チェック結果・直近イベント・最終対処・dry-run 状態を表示（ピア summary にも要約）。
  未設定時は非表示、ファイル不在・破損・鮮度切れは劣化表示。
  API: `GET /api/v2/guard`, `GET /api/v2/guard/all`。
- 障害タイムライン: メトリクスしきい値超過区間・guard イベント・デプロイ・
  監査ログ・アラートの統合表示（期間・種別フィルタ）。
  API: `GET /api/v2/timeline`。
- 全台横断ログ検索（pm2 / journal / guard / file、文字列・正規表現、件数上限、
  部分失敗表示）と SSE follow ストリーミング、ログダウンロード。
  API: `GET /api/v2/logs/search`, `GET /api/v2/logs/search/all`,
  `GET /api/v2/logs/follow`, `GET /api/v2/logs/download`。
- ディスク内訳: マウント別使用率・inode、大きなディレクトリ Top
  （手動走査＋キャッシュ、対象は `disk.paths` 配下のみ）。
  API: `GET /api/v2/disk`, `POST /api/v2/disk/scan`。
