# セキュリティポリシー

[English](SECURITY.md) | [日本語](SECURITY.ja.md)

## 前提（重要）

sabakan は、**信頼できるネットワーク内でのみ到達できる**ことを前提に設計されています。

- **sabakan-portal にはログイン認証がありません。** 到達できる人は、設定で
  有効化した機能の範囲で操作できます。Web ターミナル・ファイル書き込み・
  サービス操作・再起動などの危険な機能はすべて既定で無効（opt-in）ですが、
  有効化して root で実行すれば、到達できる人は root 相当の操作ができます。
- 既定のバインドは `127.0.0.1` です。Tailscale の tailnet 内など、信頼できる
  ネットワークへ開く場合のみ `bind = "auto"` や具体的な IP を明示してください。
  **公開ネットワーク（インターネット）に直接晒さないでください。**
- ブラウザ経由の CSRF / DNS リバインディング対策として Origin / Host 許可リストと
  CSRF ガードを必須化していますが、これはネットワーク到達制限の代替にはなりません。
- **sabakan-guard の対処（再起動・ログ切り捨て等）は既定で無効**です。
  導入は dry-run（検知のみ）から始め、判定を確認してから段階的に有効化してください。
- Webhook URL 等の秘密情報は設定ファイル（TOML）に書かず、環境変数
  （`SABAKAN_PORTAL_WEBHOOK_URL` / `SABAKAN_GUARD_WEBHOOK_URL` 等）か
  権限 0600 のファイルで渡してください。TOML に書かれた秘密情報は無視されます。
- portal の自己アップデートは、設定で宣言した取得元 URL（https 必須）と
  SHA-256 が一致した場合のみ置換します。宣言が無ければ何も取得しません。

## 脆弱性の報告

脆弱性を見つけた場合は、公開 Issue ではなく GitHub の
**Security Advisories（Private vulnerability reporting）** から報告してください。
報告はこの経路のみで受け付けます。

報告には、再現手順・影響範囲・対象バージョン（portal / guard それぞれ）を含めてください。
修正が公開されるまでは、詳細を公開しないようご協力をお願いします。

## サポート対象

最新リリースのみを対象とします。portal と guard は個別にバージョンを持ちます
（`packages/portal/CHANGELOG.md` / `packages/guard/CHANGELOG.md` 参照）。
