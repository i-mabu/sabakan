# Changelog

sabakan 全体の変更履歴です。コンポーネント個別の詳細は
[packages/portal/CHANGELOG.md](packages/portal/CHANGELOG.md) と
[packages/guard/CHANGELOG.md](packages/guard/CHANGELOG.md) を参照してください。

## [Unreleased]

- CONTRIBUTING・SECURITYを日本語正本化し（日本語 `*.md`／英語 `*.en.md`）、英語のみだったCODE_OF_CONDUCT・THIRD_PARTY_LICENSESも日本語正本化した（日本語版を新規作成、英語は `*.en.md`）。言語切替リンクと参照を更新した。

- ドキュメント構成を最適化: 日本語READMEを正本（`README.md`）とし、英語版を `README.en.md` へ移した（言語切替リンクと参照を更新）。

- 依存関係の不安定化を防ぐ機構をそろえた（DependabotのActionsもminor/patchグループ化・major分離へ統一、CI依存監査 `bun audit` をportal/guard両方へ追加、更新・戻し手順の文書化）

- イシューフォーム・PRテンプレートの表記を英日併記の統一形へそろえた（リポジトリ固有項目は保持）

- CI の build ジョブに Bun バージョンマトリクスを追加した
  （`engines.bun` 下限の 1.4.0・現行固定版 1.4.4・latest × portal / guard）。
  成果物アップロードは現行固定版のみに限定し、名前の競合を避けた。

- イシュー・プルリクエスト運用を全リポジトリ共通の形へ統一した（小さい話題ごとにイシューを一つ作成し、節目ごとにメモコメントを残す。イシューテンプレート3種、PRテンプレート、ラベル体系、CONTRIBUTINGの明記）。

- バージョン管理を全リポジトリ共通の形へ統一した（SemVer、GPG署名タグ `vX.Y.Z`、CHANGELOGの `[Unreleased]` 運用、タグ起点のReleaseワークフローでのタグ・版表記一致検証）。

- Documentation: added English and Japanese READMEs (README.md / README.ja.md) and bilingual CONTRIBUTING / SECURITY docs.

- CI: main への push では実行をキャンセルしないようにし（PR のみ）、
  checkout の資格情報を残さないようにした。
- 公開前チェック（`scripts/check-public.sh`）の重大な黙殺を修正:
  grep の引数が壊れていて実パターンが検索されておらず、常に OK に
  なっていた。検出時は場所（ファイル名）と種別だけを表示し、検出値を
  ログへ再掲しない。grep 自体の失敗も「一致なし」にせず失敗扱いにした。
- Release: タグ形式を `vX.Y.Z` に限定し、履歴含む公開前チェックと、
  portal / guard の版表記（package.json とコード内 VERSION）の一致検証を
  追加した。
- `.gitattributes` を追加し、Windows でも改行コードが揃うようにした。

- 公開準備: 全履歴対象の個人情報チェック（`check-public.sh --history`）、
  Dependabot（週次・グループ化）、Issue/PR テンプレート、行動規範、
  第三者ライセンス表記、公開前チェックリスト
  （[docs/public-release-checklist.md](docs/public-release-checklist.md)）を追加。
  脆弱性報告先を GitHub Private Vulnerability Reporting に一本化。
- portal: 更新アーティファクト配布（`updateArtifactsDir`、既定無効）を追加。

- server-portal / server-guard を **sabakan** モノレポに統合
  （`packages/portal` = sabakan-portal、`packages/guard` = sabakan-guard）。
  UI・通知文面の既定値を sabakan 表記に統一し、バイナリ名・ユニット名・
  設定パス・環境変数名を新名称へ改名（旧環境変数名は後方互換として継続サポート）。
  移行手順は [docs/migration-to-sabakan.md](docs/migration-to-sabakan.md)。
- portal 2.1.0 / guard 2.2.0 として初回公開。
