# コントリビューションガイド

[English](CONTRIBUTING.md) | [日本語](CONTRIBUTING.ja.md)

## 開発環境

- [Bun](https://bun.sh) 1.4 系（ビルド・テストに必要。実行時は不要）
- Linux（x86_64 想定。他プラットフォームでもテストは動きます）

```bash
bun run install:all   # 両パッケージの依存をインストール
bun run verify        # check-public + typecheck + test + build
```

各パッケージ単体でも作業できます。

```bash
cd packages/portal    # または packages/guard
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

## 変更のルール

- **安全な既定値を崩さない**: 危険な機能・対処は opt-in のままにし、既定で
  有効化する変更は理由を明記してください。
- **個人インフラ情報を含めない**: 実ホスト名・実 IP・tailnet 名・実 Webhook URL・
  実プロセス名などをコード・テスト・ドキュメント・設定例に書かないでください。
  例示は `host-a` / `example.com` 等の架空の値を使います。
  `bun run check-public` が混入をチェックします（CI でも実行されます）。
- **秘密情報をコミットしない**: Webhook URL・トークン・鍵は環境変数か
  権限付きファイルでのみ渡す設計を維持してください。CI で gitleaks も実行します。
- 設定形式・状態ファイル形式（guard の `state.json` / `events.jsonl`）を変える場合は、
  後方互換を保つか、移行手順をドキュメントに追記してください。
  portal は guard の状態を読み取り専用で表示するだけです（対処は guard の責務）。
- 変更に対応するテストを追加し、該当パッケージの `CHANGELOG.md` に追記してください。

## コミットメッセージ

英語の [Conventional Commits](https://www.conventionalcommits.org/) 形式で書いてください。

```text
feat(portal): add disk usage breakdown page
fix(guard): parse ss output without State column
docs: document sabakan rename migration
```

件名は72文字以内。本文には What / Why を英語で書いてください。

## リリース

[docs/release.md](docs/release.md) を参照してください。

## イシューとプルリクエスト

- イシューは小さい話題ごとに一つ作成してください。大きな作業は
  小さい話題へ分けてイシューを切り、親イシューには子イシューへの
  リンクと全体像だけを残してください。
- 作業の節目ごとに、進捗・判断と理由・検証結果・残件をメモとして
  イシューへコメントでまとめて追加してください。イシューを閉じる前に
  結果（コミット、テスト・CI、未確認事項）をコメントし、イシューだけ
  読めば経緯が追える形にしてください。
- イシューテンプレート（バグ報告 / 機能要望 / 作業）を使ってください。
  ラベルは種類 `bug` / `enhancement` / `task` / `documentation`、
  優先度 `priority: high` / `priority: low`、
  状態 `blocked` / `needs decision` です。
- Pull Request は小さく、1イシューの範囲に絞り、`Closes #<番号>` で
  イシューと連携してください。検証結果を書き、CI が緑のときだけ
  マージしてください。
- コミットメッセージは英語の
  [Conventional Commits](https://www.conventionalcommits.org/) 形式で、
  コミットには GPG 署名を付けてください。
- 秘密情報や個人情報をイシュー・Pull Request に書かないでください。
  伏せてから貼ってください。

## 依存関係の更新

- 直接依存は `package.json`、推移的依存は `bun.lock`（packages/portal・packages/guard） で固定します。
  導入は `bun install --frozen-lockfile`（ロック一致インストール）を使い、
  ロックを書き換えたまま進めないでください。
- 更新は Dependabot の PR（週次、minor/patch はグループ化、major は
  個別、GitHub Actions も対象）で提案されます。CI（ビルド・依存監査
  `bun audit`）が緑のものだけ取り込んでください。major 更新は変更内容と
  影響範囲を確認してから取り込んでください。
- 手で上げる場合は `package.json` と `bun.lock`（packages/portal・packages/guard） を同じ変更で
  更新し、`bun install --frozen-lockfile` と
  `bun audit` を通してください。
- 監査の除外は、修正版が無い場合だけ理由と確認日を添えて1件ずつ
  入れてください。修正版が出たら除外を外して版を上げてください。
- 戻す場合は、更新コミットを revert するだけで宣言とロックが一緒に
  戻ります。ロックだけ・宣言だけを戻さないでください。
