# リリース手順

sabakan は portal と guard で個別のバージョンを持ちますが、リリース成果物は
モノレポのタグ `vX.Y.Z` でまとめて公開します。

## 成果物

| ファイル | 内容 |
|---|---|
| `sabakan-portal-linux-x64` | sabakan-portal 単一バイナリ（linux-x64） |
| `sabakan-guard-linux-x64` | sabakan-guard 単一バイナリ（linux-x64） |
| `SHA256SUMS` | 上記2ファイルの SHA-256 チェックサム |

## 手順

1. 変更を main にマージし、両パッケージの `CHANGELOG.md` とルートの
   `CHANGELOG.md` を更新する。バージョンを上げる場合は
   `packages/portal/package.json` と `packages/portal/src/server/config.ts` の
   `VERSION`、`packages/guard/package.json` と `packages/guard/src/main.ts` の
   `VERSION` を揃える。
2. ローカルで検証する。

   ```bash
   bun run install:all
   bun run verify   # check-public + typecheck + test + build
   ```

3. タグを打って push する。

   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

4. GitHub Actions の Release ワークフローが、check-public・型チェック・テスト・
   ビルドを実行し、両バイナリと `SHA256SUMS` を GitHub Release に添付する。
5. Release の成果物をダウンロードし、チェックサムを検証してから各台へ配置する。

   ```bash
   sha256sum -c SHA256SUMS
   sudo install -m 0755 sabakan-portal-linux-x64 /usr/local/bin/sabakan-portal
   sudo install -m 0755 sabakan-guard-linux-x64 /usr/local/bin/sabakan-guard
   ```

## 自己アップデートとの関係

portal の自己アップデート機能（`features.selfUpdate`）を使う場合は、各台の
`portal.toml` に取得元 URL と SHA-256 を宣言します。`SHA256SUMS` の値と
宣言が一致した場合のみ置換され、失敗時は旧バイナリ（`.prev`）へ自動で戻ります。

```toml
[[updateComponents]]
name = "portal"
url = "https://example.com/releases/sabakan-portal-linux-x64"
sha256 = "<SHA256SUMS の値>"
installPath = "/usr/local/bin/sabakan-portal"
restartCmd = "systemctl restart sabakan-portal"
healthUrl = "http://127.0.0.1:8800/healthz"

[[updateComponents]]
name = "guard"
url = "https://example.com/releases/sabakan-guard-linux-x64"
sha256 = "<SHA256SUMS の値>"
installPath = "/usr/local/bin/sabakan-guard"
```

宣言が無い台では何も取得しません。実置換の前に、並行インスタンス等で
取得・検証・切替・ロールバックの流れを確認してください。
