# Contributing

sabakan-portal への貢献ありがとうございます。バグ報告・機能提案・
プルリクエストを歓迎します。

## 開発手順

前提: Bun 1.4 系、Linux（開発は他 OS でも可。単一バイナリは linux-x64 向け）。

```bash
bun install          # 依存インストール（bun.lock あり）
bun run dev          # バックエンド開発サーバー（--watch、既定 http://127.0.0.1:8800）
bun run dev:web      # フロントエンド開発サーバー（Vite、API へプロキシ）
```

`dev` と `dev:web` を両方起動すると、Vite 側から API へプロキシして開発できます。
設定ファイル無しでも安全な既定値（`127.0.0.1` バインド、features すべて無効）で
起動します。危険な機能を試す場合は、ローカルの設定ファイルや環境変数
（`SABAKAN_PORTAL_ENABLE_*`）で明示的に opt-in してください。

## テスト・型チェック・ビルド

プルリクエスト前に以下を通してください（CI でも同じチェックが走ります）。

```bash
bun test             # テスト
bun run typecheck    # サーバー / Web 両方の型チェック
bun run build        # フロントビルド + 埋め込み + bun build --compile
                     # → dist/sabakan-portal（linux-x64 単一バイナリ）
bash scripts/check-public.sh   # 個人インフラ情報の混入チェック（下記）
```

## 個人情報をコミットしないこと（重要）

このリポジトリは公開前提です。**個人／組織のインフラ情報を絶対に
コミットしないでください。**

- 実ホスト名、tailnet 名、実 IP アドレス、実 URL、運用対象の具体名、
  個別インシデントの経緯などを、コード・ドキュメント・設定例・テスト・
  コミットメッセージ・Issue / PR 本文に書かないでください。
- 例示は `host-a` / `host-b`、`example.com`、
  `host-a.example-tailnet.ts.net`、`100.64.0.x` のようなプレースホルダに
  留めてください。
- ホストごとの実値設定は各ホストのローカルに置くものです
  （`hosts/*.toml` は `.gitignore` 対象。テンプレートは
  `hosts/*.example.toml` のみ）。実値ファイルを `git add -f` しないでください。
- 秘密情報（Webhook URL、トークン等）は環境変数のみで渡し、リポジトリに
  書かないでください（`.env.example` 参照）。
- コミット前に必ず実行してください:

  ```bash
  bash scripts/check-public.sh
  ```

  CI でもこのチェックと gitleaks が実行され、混入があると失敗します。

## 設計上の約束

変更時は以下の前提を壊さないでください（詳細は [DESIGN.md](DESIGN.md)）。

- **安全な既定値**: bind 既定 `127.0.0.1`（`bind = "auto"` は Tailscale IP
  自動検出の明示 opt-in）、peers 既定は空、root 既定はホームディレクトリ。
- **危険機能は opt-in**: `[features]` の `terminal` / `fileWrite` /
  `serviceActions` / `reboot` はすべて既定 `false`。デプロイは
  `deployTargets` 設定が opt-in。新しい危険な操作を追加する場合は
  同様に opt-in フラグの配下に置いてください。
- **認証なし・信頼できるネットワーク内専用**という前提（[SECURITY.md](SECURITY.md)）。
  Origin / Host 許可リストと CSRF ガードを弱める変更は慎重に議論してください。
- 特定環境向け機能（Tailscale / systemd / pm2 / apt / Webhook）は任意機能として
  切り分け、無い環境でも本体が動作すること。

## プルリクエスト

- 変更の目的と影響範囲を説明してください。セキュリティに関わる変更は
  その旨を明記してください。
- 脆弱性の報告は公開 PR / Issue ではなく [SECURITY.md](SECURITY.md) の
  手順でお願いします。
- ライセンスは [MIT](LICENSE) です。貢献したコードも同ライセンスで
  提供されるものとします。
