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
