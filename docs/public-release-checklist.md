# 公開前チェックリスト

sabakan リポジトリを public にする前後に行う作業の一覧です。
リポジトリ内の整備（コード・ドキュメント・CI）と、GitHub 側の設定に分かれます。

## リポジトリ内（公開前に完了させる）

- [ ] `bash scripts/check-public.sh`（作業ツリー）と
      `bash scripts/check-public.sh --history`（全履歴）が通る
- [ ] gitleaks（CI、全履歴）が通る。手元でも全履歴をスキャンする場合は
      `gitleaks git .` を使う
- [ ] Release 成果物（バイナリ）に個人インフラ情報が含まれていない
      （`strings` で実ホスト名・tailnet 名・実 IP・Webhook URL を検索）
- [ ] 安全な既定値: portal は `127.0.0.1` バインド、危険機能はすべて
      opt-in、guard の対処は既定無効、更新アーティファクト配布は既定無効、
      自己アップデートは https + SHA-256 検証必須
- [ ] 設定例（`*.example.toml` / `.env.example`）が汎用プレースホルダのみ
- [ ] README / SECURITY.md に「ログイン認証なし・信頼できるネットワーク
      前提」が明記されている
- [ ] LICENSE（MIT）と [THIRD_PARTY_LICENSES.md](../THIRD_PARTY_LICENSES.md)
      の帰属表記が最新
- [ ] README のクイックスタートが実際に動く（ビルド → 起動 → `/healthz`、
      guard の `--dry-run`）
- [ ] CHANGELOG の Unreleased が実態と合っている
- [ ] CI が green（check-public / build / gitleaks）

## GitHub 側（公開時に設定する）

リポジトリを public にした直後に、以下を設定してください。

### Settings → General

- [ ] Description（案）:
      `Self-hosted multi-host server portal and self-monitoring guard. Single Bun binaries, safe defaults, no cloud required.`
- [ ] Website: 任意（無ければ空欄）
- [ ] Topics（案）: `self-hosted`, `server-monitoring`, `homelab`,
      `tailscale`, `systemd`, `bun`, `typescript`, `discord-webhook`
- [ ] Features: Issues 有効。Wiki / Projects / Discussions は必要に応じて
      （Discussions を有効化する場合は運用方針を決める）

### Settings → Security（Code security and analysis）

- [ ] Private Vulnerability Reporting を有効化
      （SECURITY.md の報告経路はこれ前提）
- [ ] Secret scanning を有効化
- [ ] Push protection を有効化
- [ ] Dependabot alerts を有効化
- [ ] Dependabot security updates を有効化
      （version updates は `.github/dependabot.yml` で週次・グループ化済み）
- [ ] Code scanning（CodeQL）は任意。導入する場合は default setup を検討

### Settings → Branches（branch protection）

`main` に対して以下を推奨します（個人運用なら最小限で可）。

- [ ] Require status checks to pass before merging
      （`check-public` / `build` / `gitleaks`）
- [ ] Require branches to be up to date before merging（任意）
- [ ] Require signed commits（運用が署名付きコミット前提の場合）
- [ ] Block force pushes / Restrict deletions（既定のまま）

### Settings → Actions

- [ ] Workflow permissions は read-only 既定のまま
      （release ジョブだけが `contents: write` を明示している）
- [ ] Fork からの PR に対するワークフロー承認を要求する設定を確認

### 公開直後の確認

- [ ] ログアウト状態（または別アカウント）で README・Release・
      アセットがダウンロードできる
- [ ] 自己アップデートの取得元を GitHub Releases URL に切り替える場合は、
      各ホストの `[[updateComponents]]` の `url` を更新し、SHA-256 が
      Release の `SHA256SUMS` と一致することを確認してから有効化する
- [ ] Issue テンプレート・PR テンプレートが表示される
- [ ] Security タブから「Report a vulnerability」が使える
