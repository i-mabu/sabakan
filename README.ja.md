# sabakan

[English](README.md) | [日本語](README.ja.md)

自分のサーバー（VPS・自宅サーバー等）を、ブラウザからの監視・管理と
サーバー自身による自己監視・一次対処で運用するためのツール群です。
TypeScript + Bun 製で、どちらもランタイム依存のない単一バイナリとして配布できます。

| コンポーネント | 役割 | 詳細 |
|---|---|---|
| **sabakan-portal** | 複数台の状態を1画面で見る統合管理ポータル（Web UI + API）。各ホストに1つ配置し、ピア設定で互いを参照します | [packages/portal](packages/portal/README.md) |
| **sabakan-guard** | サーバー自身が異常を検知し、一次対処（再起動・ログ切り捨て等）と通知を行う自己監視エージェント。systemd timer で1分間隔に実行します（常駐しません） | [packages/guard](packages/guard/README.md) |

> **⚠️ セキュリティ上の前提（必読）**
>
> sabakan-portal には**ログイン認証がありません**。信頼できるネットワーク
> （推奨: Tailscale の tailnet 内）からのみ到達できる場所で使うためのツールです。
> **公開ネットワーク（インターネット）に直接晒さないでください。**
> 既定値は安全側（`127.0.0.1` バインド、危険な機能はすべて無効、guard の対処は
> opt-in）にしてありますが、機能を有効化して root で実行すれば、到達できる人は
> root 相当の操作ができます。詳細は [SECURITY.md](SECURITY.md) を参照してください。

## 役割分担

- **見る・操作する**のは portal。メトリクス履歴、サービス状態、ログ、ファイル、
  Web ターミナル、デプロイ、設定 GUI、全台一括操作などを提供します。
- **見張って対処する**のは guard。プロセス停止・接続喪失・リソース逼迫・
  ログ肥大・HTTP 無応答・証明書期限・inode・待ち受けポート・systemd タイマーを
  宣言型チェックで検知し、通知と（opt-in 時のみ）一次対処を行います。
- guard は状態を `state.json` / `events.jsonl` に書き、portal はそれを
  **読み取り専用**で表示します（ホームの guard 表示・タイムライン連携）。
  対処の実行主体は guard だけに寄せ、二重実装を避けています。
  dry-run 運用中は専用の状態出力先（`dryRunStateDir`）経由で判定だけを表示できます。

## アーキテクチャ

```mermaid
flowchart TB
    browser["ブラウザ<br/>(信頼できるネットワーク内のみ)"]
    webhook["Webhook 通知<br/>(Discord / Slack / 汎用)"]
    subgraph hostA["host-a"]
        portalA["sabakan-portal :8800"]
        stateA[("state.json / events.jsonl")]
        guardA["sabakan-guard<br/>(systemd timer 1分)"]
        guardA -->|書込| stateA
        stateA -->|読取| portalA
    end
    subgraph hostB["host-b"]
        portalB["sabakan-portal :8800"]
        stateB[("state.json / events.jsonl")]
        guardB["sabakan-guard<br/>(systemd timer 1分)"]
        guardB -->|書込| stateB
        stateB -->|読取| portalB
    end
    subgraph hostC["host-c"]
        portalC["sabakan-portal :8800"]
        stateC[("state.json / events.jsonl")]
        guardC["sabakan-guard<br/>(systemd timer 1分)"]
        guardC -->|書込| stateC
        stateC -->|読取| portalC
    end
    browser -->|"HTTP / SSE / WebSocket<br/>(任意で Tailscale Serve HTTPS)"| portalA
    browser --> portalB
    browser --> portalC
    portalA <-->|"peer API"| portalB
    portalB <-->|"peer API"| portalC
    portalA <-->|"peer API"| portalC
    guardA --> webhook
    guardB --> webhook
    guardC --> webhook
    portalA -.->|"更新アーティファクト配布<br/>/updates/ (任意・1台のみで可)"| portalB
    portalA -.-> portalC
```

- portal 同士はピア API で互いのサマリー・guard 状態・ログを横断表示します。
  中央サーバーは不要で、どの台の portal からでも全台を見られます。
- guard は各台で独立に動き、portal が落ちていても検知・対処・通知を続けます。
- ブラウザからのアクセスは信頼できるネットワーク内を前提とし、HTTPS が必要な
  機能（Web Push 等）では Tailscale Serve 経由の HTTPS を使います。
- 自己アップデートの取得元は公開 URL（GitHub Releases 等）のほか、1台の portal が
  `updateArtifactsDir` で配布する `/updates/<filename>` でも構いません
  （プライベートネットワーク内で完結。取得側の SHA-256 検証付き）。

## クイックスタート

前提: Linux（x86_64）、ビルドには [Bun](https://bun.sh) が必要です（実行時は不要）。
監視対象に応じて systemd / pm2 / iproute2 (`ss`) を使います。

```bash
# 両パッケージをビルドする (dist/sabakan-portal, dist/sabakan-guard)
bun run build

# --- portal ---
sudo install -m 0755 packages/portal/dist/sabakan-portal /usr/local/bin/sabakan-portal
sudo mkdir -p /etc/sabakan /var/lib/sabakan/portal
sudo cp packages/portal/hosts/host-a.example.toml /etc/sabakan/portal.toml
sudoedit /etc/sabakan/portal.toml        # 自分の環境に合わせて編集
sudo install -m 0600 packages/portal/deploy/env.example /etc/sabakan/portal.env
sudo cp packages/portal/deploy/sabakan-portal.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sabakan-portal

# --- guard (まず dry-run で判定を確認する) ---
sudo install -m 0755 packages/guard/dist/sabakan-guard /usr/local/bin/sabakan-guard
sudo mkdir -p /etc/sabakan /var/lib/sabakan/guard
sudo cp packages/guard/examples/guard.example.toml /etc/sabakan/guard.toml
sudoedit /etc/sabakan/guard.toml         # 自分の環境に合わせて編集
sudo install -m 0600 packages/guard/deploy/env.example /etc/sabakan/guard.env
sudo /usr/local/bin/sabakan-guard run --config /etc/sabakan/guard.toml --dry-run
sudo cp packages/guard/deploy/sabakan-guard.service packages/guard/deploy/sabakan-guard.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sabakan-guard.timer
```

guard は dry-run で数日判定を確認してから `dryRun = false` にし、さらに様子を
見てから `actions.enabled = true` で対処を有効化してください。
portal と guard を連携させる場合は、portal 設定に次を追加します。

```toml
[guard]
stateDir = "/var/lib/sabakan/guard"
# dry-run 運用中は dryRunStateDir を guard 側と合わせて指定する
# dryRunStateDir = "/var/lib/sabakan/guard-dry-run"
# dryRun = true
```

設定の詳細は各パッケージの README と設定例が正です。
旧名称（server-portal / server-guard）からの移行は
[docs/migration-to-sabakan.md](docs/migration-to-sabakan.md) を参照してください。

## 開発

モノレポですが、各パッケージは独立した `package.json` / `bun.lock` を持ちます。
ルートから両パッケージの検証をまとめて実行できます。

```bash
bun run install:all   # 両パッケージの依存をインストール
bun run typecheck     # 両パッケージの型チェック
bun run test          # 両パッケージのテスト
bun run build         # 両バイナリをビルド
bun run check-public  # 個人インフラ情報・秘密情報の混入チェック
bun run verify        # 上記すべて
```

## リリース

タグ `vX.Y.Z` を push すると GitHub Actions が両バイナリ
（`sabakan-portal-linux-x64` / `sabakan-guard-linux-x64`）と
`SHA256SUMS` をビルドして Release に添付します。手順の詳細は
[docs/release.md](docs/release.md) を参照してください。
portal の自己アップデート機能は、取得元 URL と SHA-256 を設定で宣言した場合のみ
この成果物を使って更新できます（宣言が無ければ何も取得しません）。

## ライセンス

[MIT](LICENSE)
