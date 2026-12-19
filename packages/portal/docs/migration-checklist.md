# 移行チェックリスト（ホストごと）

旧版（Python、8800）から v2（単一バイナリ）へ、ホストごとに並行稼働で移行するための
チェックリスト。1台ずつ実施し、全ホストを同時に止めない。設計背景は
[../DESIGN.md](../DESIGN.md)「移行 / ロールバック」を参照。

対象ホスト: ☐ host-a　☐ host-b　☐ host-c（ホストごとにこのリストを1周する。
ホスト名は各自の環境のものに読み替えること）

前提: 旧版 8800 / 新版並行 8801。ホスト名は MagicDNS 名で書く
（例: `host-a.example-tailnet.ts.net`。事前確認で正式名を確認してから使うこと）。

> **公開リポジトリ化の前提**: v2 の公開は、既存プライベートリポジトリの履歴を
> 引き継がない**新規リポジトリ**（または orphan ブランチ）として出す前提です
> （既存履歴には実 IP 等のインフラ情報が含まれるため、そのまま公開化は不可）。
> 詳細と公開前チェックリストは [../DESIGN.md](../DESIGN.md)「公開リポジトリ化」を
> 参照してください。移行作業で使う実値設定は各ホストのローカルに置き、
> リポジトリにコミットしないでください。

## 0. 事前確認（未確認事項を潰す）

- [ ] MagicDNS が有効か、各ホストの正式な MagicDNS 名を確認した
      （`tailscale status`、`tailscale ip -4`、ブラウザ / `ping <MagicDNS名>` で名前解決確認）
- [ ] 現行ユニットの設定を確認した（旧 `SABAKAN_PORTAL_HOST` 等の実値、drop-in の有無）
      ```bash
      systemctl cat sabakan-portal
      systemctl status sabakan-portal
      ```
- [ ] 実機の監視対象サービス（`services`）を確認した
- [ ] 実機のデプロイ対象（`deployTargets` の名前・配置先・保護ファイル）を確認した
      （対象が無いホストは空のまま）
- [ ] 旧 `links.json` の内容を確認し、TOML の `links` へ移す内容を決めた
      （IP 直書きの URL は MagicDNS 名に置き換える）
- [ ] アラート通知先（Discord / Slack / その他 Webhook / 不要）を決めた
- [ ] 有効化する機能（`[features]` の `terminal` / `fileWrite` /
      `serviceActions` / `reboot`）を必要最小限に決めた（すべて既定 false）
- [ ] バインド方法を決めた（既定 `127.0.0.1` / `bind = "auto"` の Tailscale IP
      自動検出 opt-in / Tailscale Serve 経由）。公開ネットワークに晒さないこと
- [ ] テンプレート（`hosts/host-a.example.toml` 等）をコピーして実値を書き、
      ローカル配置用ファイルを用意した。プレースホルダ
      （`example.com`、`example-tailnet` 等）が残っていないことを確認した
- [ ] 実値ファイルをリポジトリにコミットしていないことを確認した
      （`hosts/*.toml` は gitignore 対象。`bash scripts/check-public.sh` で確認）

## 1. 配置

- [ ] CI 成果物（または `bun run build`）の単一バイナリを取得した
- [ ] バイナリを配置した
      ```bash
      sudo install -d -m 0755 /opt/sabakan
      sudo install -m 0755 sabakan-portal /usr/local/bin/sabakan-portal
      ```
- [ ] 設定を配置した（実値を書いたローカルファイルを配置する）
      ```bash
      sudo install -d -m 0755 /etc/sabakan
      sudo install -m 0644 /tmp/portal.toml /etc/sabakan/portal.toml
      ```
- [ ] Webhook を使う場合: `/etc/sabakan/portal.env` を作成した（0600、root 所有）
      ```bash
      sudo install -m 0600 deploy/env.example /etc/sabakan/portal.env
      sudoedit /etc/sabakan/portal.env   # SABAKAN_PORTAL_WEBHOOK_URL を設定
      ```
- [ ] 並行稼働用ユニットを配置した
      ```bash
      sudo install -m 0644 deploy/sabakan-portal.service /etc/systemd/system/
      sudo systemctl daemon-reload
      ```

## 2. 8801 並行起動と確認

- [ ] 並行インスタンスを起動した（旧版 8800 は稼働したまま）
      ```bash
      sudo systemctl enable --now sabakan-portal
      systemctl status sabakan-portal
      journalctl -u sabakan-portal -n 50 --no-pager
      ```
- [ ] 起動ログでバインド先が意図どおりであることを確認した
      （`bind = "auto"` の場合は自ホストの Tailscale IP であること。
      `127.0.0.1` フォールバックになっていたら tailscaled / IP 検出を調査する）
- [ ] ヘルスチェックが通る
      ```bash
      curl -fsS http://<ホストのMagicDNS名>:8801/healthz
      ```
- [ ] ブラウザで `http://<ホストのMagicDNS名>:8801` を開き、マルチホスト・ホームが
      表示される（未移行ホストもフォールバック表示されること）
- [ ] 監視（CPU / メモリ / ディスク / サービス / apt 更新）が実機と一致する
- [ ] 履歴グラフにデータが蓄積され始めた（数分待って再確認）
- [ ] Tailscale 状態（自ホスト・ピア、direct / relay）が表示される（Tailscale 使用時）
- [ ] 有効化した features のみ操作でき、無効な機能は拒否されることを確認した
      （例: `terminal = false` なら Web ターミナルが開かない）
- [ ] `features.terminal` 有効時: Web ターミナルが開き、コマンドが実行できる。
      監査ログに記録が残る
- [ ] ファイル一覧・閲覧ができる（編集・削除の確認は `features.fileWrite` 有効時のみ、
      無害なテストファイルで行う）
- [ ] ログビューアで pm2 / journal / ファイルログが見える（該当環境のみ）
- [ ] デプロイ対象を設定したホスト: 対象一覧の表示が実機と一致する
      （並行期間中はデプロイ反映を新旧どちらか一方からのみ行う。原則、切替までは旧版から）
- [ ] Webhook 設定時: テスト通知またはしきい値到達で通知が届く
      （届かない場合は `journalctl -u sabakan-portal` と env の値を確認）
- [ ] ダーク / ライト / システム切替と、モバイル幅での表示を確認した
- [ ] 数時間〜1日程度並行稼働させ、再起動ループや watchdog 発火が無いことを確認した
      ```bash
      systemctl status sabakan-portal
      journalctl -u sabakan-portal --since today --no-pager | tail -n 100
      ```

## 3. 8800 切替

- [ ] 旧ユニットファイルを退避した（ロールバック用。削除しない）
      ```bash
      sudo cp -a /etc/systemd/system/sabakan-portal.service \
        /etc/systemd/system/sabakan-portal.service.v1.bak
      # drop-in がある場合は /etc/systemd/system/sabakan-portal.service.d/ も退避する
      ```
- [ ] 本番用ユニットを配置した
      ```bash
      sudo install -m 0644 deploy/sabakan-portal.service /etc/systemd/system/sabakan-portal.service
      sudo systemctl daemon-reload
      ```
- [ ] 旧版と並行インスタンスを止め、新版を 8800 で起動した
      ```bash
      sudo systemctl stop sabakan-portal sabakan-portal
      sudo systemctl disable sabakan-portal
      sudo systemctl enable --now sabakan-portal
      systemctl status sabakan-portal
      ```
- [ ] ヘルスチェックと画面を確認した
      ```bash
      curl -fsS http://<ホストのMagicDNS名>:8800/healthz
      ```
      ブラウザで `http://<ホストのMagicDNS名>:8800` を開き、マルチホスト・ホーム・
      監視・有効化した features・履歴を確認する
- [ ] 他ホストのポータルから、このホストが新版として表示されることを確認した
      （peers は 8800 を指したまま切替前後で追随する）
- [ ] アラート通知が二重に届いていないことを確認した
      （並行インスタンス停止済みであること）

## 4. ロールバック（問題発生時）

- [ ] 新版を止め、退避した旧ユニットを戻して起動する
      ```bash
      sudo systemctl stop sabakan-portal
      sudo cp -a /etc/systemd/system/sabakan-portal.service.v1.bak \
        /etc/systemd/system/sabakan-portal.service
      sudo systemctl daemon-reload
      sudo systemctl enable --now sabakan-portal
      systemctl status sabakan-portal
      ```
- [ ] 旧版画面（8800）が表示されることを確認した
- [ ] 原因を記録した（`journalctl -u sabakan-portal` の新版側ログを退避しておく）

新版のデータ（`/var/lib/sabakan/portal`、`/var/lib/sabakan/portal`）と
`/opt/sabakan` は残しても旧版に影響しない。再移行時に再利用できる。

## 5. 全ホスト移行後の後片付け

- [ ] 全ホストで 8800 が新版であることを確認した（各ホストの画面とマルチホスト・ホーム）
- [ ] 並行用ユニット（`sabakan-portal.service`）が全ホストで無効化されている
- [ ] 安定稼働を確認したうえで、旧版ディレクトリと退避ユニットの処分を決めた
      （即削除せず、一定期間残してから判断する）
- [ ] 各ホストの実値設定がローカル（`/etc/sabakan/portal.toml`）にのみ存在し、
      リポジトリに実値が入っていないことを確認した
      （`bash scripts/check-public.sh` と gitleaks が CI で通ること）
- [ ] 公開する場合は、履歴を引き継がない新規リポジトリとして出す前提を再確認し、
      [../DESIGN.md](../DESIGN.md)「公開リポジトリ化」の公開前チェックリストを完了した
