#!/usr/bin/env bash
# ------------------------------------------------------------
# 公開前チェック: リポジトリ内に個人インフラ情報・秘密情報が残っていないか grep する。
# 見つかれば一致行を表示して非0で終了する (CI から呼ぶ想定)。
#
# 使い方:
# bash scripts/check-public.sh              # リポジトリ全体 (作業ツリー)
# bash scripts/check-public.sh packages/portal
# bash scripts/check-public.sh --history    # 全履歴 (全コミットの差分+メッセージ)
#
# 注意: 検出パターン自体に実名をそのまま書くとこのスクリプトが自己検出するため、
# パターンは文字列を分割して組み立てている。
# ------------------------------------------------------------
set -u

cd "$(dirname "$0")/.." || exit 2

# ------------------------------------------------------------
# 個人インフラ情報 (分割して組み立て、自己検出を避ける)
# 実ホスト名 (前後が英字でない場合のみ。無関係な単語の一部は除外)
# ------------------------------------------------------------
names=(
  "ya""nagi"
  "ma""bu"
  "mina""se"
  "ku""ra"
)
name_pat=""
for n in "${names[@]}"; do
  name_pat="${name_pat:+$name_pat|}(^|[^A-Za-z])${n}([^A-Za-z]|\$)"
done

patterns=(
  "$name_pat"
  "tail""df0a89"                       # 実 tailnet 名
  "100"'\.64\.1\.'                      # 実 IP 帯
  "lol""testbot"                        # 実 Bot 名
  "lol""bot"
  "ma""bu-bots"
  "Cono""Ha"                            # 利用事業者名
  "i-""ma""bu"                          # 実アカウント名
  # ------------------
  # 秘密情報の形式
  # ------------------
  "discord"'\.com/api/webhooks/[0-9]+'  # Discord Webhook URL (実 ID 付き)
  "hooks"'\.slack\.com/services/[A-Z0-9]+' # Slack Webhook URL
  "BEGIN [A-Z ]*PRIVATE"" KEY"          # 秘密鍵ヘッダ
  "ghp"_[A-Za-z0-9]{20,}                # GitHub トークン形式
  "AKIA"[0-9A-Z]{16}                    # AWS アクセスキー形式
)

status=0
if [ "${1:-}" = "--history" ]; then
  # ------------------------------------------------------------
  # 全履歴: 全コミットの差分とメッセージを対象にする (author/committer の
  # メタデータは対象外。ロックファイルは作業ツリー検査と同様に除外)。
  # 履歴に混入した場合は、公開前に履歴書き換えか新規リポジトリ化が必要。
  # ------------------------------------------------------------
  history="$(git log --all --pretty=format:'%s%n%b' -p -U0 -- . ':(exclude)*bun.lock' 2>/dev/null)"
  for pat in "${patterns[@]}"; do
    if printf '%s\n' "$history" | grep -nE -- "$pat"; then
      echo "check-public: 上記の一致は履歴に含まれています。公開前に除去 (履歴書き換え) してください" >&2
      status=1
    fi
  done
else
  # ----------------------------------------------
  # 対象: 引数があればそれ、無ければリポジトリ全体
  # ----------------------------------------------
  if [ "$#" -gt 0 ]; then
    targets=("$@")
  else
    targets=(".")
  fi
  for pat in "${patterns[@]}"; do
    # -------------------------------------------------------
    # -I: バイナリ除外 / 生成物・依存・ロックファイルは対象外
    # -------------------------------------------------------
    if grep -RInE \
        --exclude-dir=node_modules \
        --exclude-dir=web-dist \
        --exclude-dir=dist \
        --exclude-dir=.git \
        --exclude=bun.lock \
        --exclude=assets.generated.ts \
        -- "$pat" "${targets[@]}"; then
      echo "check-public: 上記の一致は公開前に除去してください" >&2
      status=1
    fi
  done
fi

if [ "$status" -eq 0 ]; then
  echo "check-public: OK (個人情報・秘密情報のパターンは見つかりませんでした)"
fi
exit "$status"
