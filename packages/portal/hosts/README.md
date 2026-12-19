# hosts/ — 設定テンプレート

ホストごとの設定（ホスト名・監視対象サービス・ピア・リンク・デプロイ対象・
アラートしきい値・機能フラグ）のテンプレート置き場です。

**実値を書いた設定ファイルはリポジトリに置きません。** テンプレートをコピーして
実値を書き、各ホストのローカルに配置してください。実値ファイル
（`hosts/*.toml`。ただし `*.example.toml` を除く）は `.gitignore` 対象です。

| ファイル | 内容 |
|---|---|
| `host-a.example.toml` | Tailscale 内運用の推奨例。`bind = "auto"`、features 全有効、`root = "/"`、peers（host-a / host-b / host-c の MagicDNS 例）、links 例を含む |
| `host-b.example.toml` | 最小構成例。安全側の既定値中心（`bind = "127.0.0.1"`、peers 空、features は一部のみ有効） |

## 配置方法

```bash
# 1. テンプレートをコピーして実値を編集する（コミットしない場所で作業する）
cp hosts/host-a.example.toml /tmp/portal.toml
$EDITOR /tmp/portal.toml   # ホスト名・MagicDNS 名・services 等を実環境に合わせる

# 2. 対象ホストへ配置する
sudo install -d -m 0755 /etc/sabakan
sudo install -m 0644 /tmp/portal.toml /etc/sabakan/portal.toml

# 3. 起動（systemd を使う場合）
sudo systemctl restart sabakan-portal
```

systemd ユニット（`deploy/sabakan-portal.service`）は
`Environment=SABAKAN_PORTAL_CONFIG=/etc/sabakan/portal.toml` でこのパスを指します。

設定ファイルの解決順序:

1. 環境変数 `SABAKAN_PORTAL_CONFIG` が指すパス
2. カレントディレクトリの `./portal.toml`
3. どちらも無ければ組み込み既定値（ホスト名はシステムのホスト名、ポート 8800、
   `bind = "127.0.0.1"`、peers 空、root はホームディレクトリ、features はすべて false）

設定ファイル無しでも安全側の既定値で起動できます。まずは既定値で動作を確認し、
必要な機能だけを opt-in するのが推奨手順です（ルートの `README.md` 参照）。

## 編集時の注意

- **実値ファイルをコミットしない。** 実ホスト名・tailnet 名・IP アドレス・
  リンク先など、個人／組織のインフラ情報はリポジトリへ入れないでください。
  テンプレートの例示は `host-a`、`example.com`、
  `host-a.example-tailnet.ts.net`、`100.64.0.x` のようなプレースホルダに留めます。
  コミット前に `scripts/check-public.sh` を実行してください。
- **秘密情報を書かない。** Webhook URL 等の秘密は環境変数でのみ渡します
  （`deploy/env.example` を `/etc/sabakan/portal.env` に置き、権限 0600 にします。
  ルートの `.env.example` も参照）。
- **危険な機能は opt-in。** `[features]` の `terminal` / `fileWrite` /
  `serviceActions` / `reboot` はすべて既定 `false` です。必要なものだけを
  `true` にしてください（環境変数 `SABAKAN_PORTAL_ENABLE_*` でも有効化できます）。
  デプロイ機能は `deployTargets` を設定すること自体が opt-in です。
- **バインド先に注意。** 既定は `127.0.0.1`（ローカルホストのみ）です。
  `bind = "auto"` は Tailscale IP 自動検出の明示的な opt-in で、信頼できる
  Tailscale ネットワーク内運用を前提とします。公開ネットワークに直接晒さないでください。
- **ピア解決は MagicDNS 名で。** IP アドレスの直書きはアドレス変更に弱いため
  避けてください（例: `host-a.example-tailnet.ts.net`）。
- 変更を反映するには再起動が必要です（設定は起動時に読み切ります）。

## 環境変数による上書き

TOML の各項目は環境変数で上書きできます（環境変数が優先）。
並行稼働用ユニット（`deploy/sabakan-portal.service`）はこの仕組みで
`SABAKAN_PORTAL_PORT=8801` 等を上書きしています。一覧はルートの `README.md`「設定」を参照してください。
