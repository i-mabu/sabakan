#!/usr/bin/env bash
# 🔐 公開前チェック: リポジトリ内に個人インフラ情報・秘密情報が残っていないか調べる。
# 検出時は「場所（ファイル名）と種別」だけを表示し、検出値そのものは
# ログへ再掲しない。見つかれば非0で終了する (CI から呼ぶ想定)。
#
# 💡 使い方:
# bash scripts/check-public.sh              # リポジトリ全体 (作業ツリー)
# bash scripts/check-public.sh packages/portal
# bash scripts/check-public.sh --history    # 全履歴 (全コミットの差分+メッセージ)
#
# ⚠️ 注意: 検出パターン自体に実名をそのまま書くとこのスクリプトが自己検出するため、
# パターンは文字列を分割して組み立てている。
set -u

cd "$(dirname "$0")/.." || exit 2

# 📌 個人インフラ情報 (分割して組み立て、自己検出を避ける)
# 実ホスト名 (前後が英字でない場合のみ。無関係な単語の一部は除外)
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

# 📌 種別ラベルとパターンを対で持つ（表示するのはラベルだけ）
labels=(
  "個人ホスト名"
  "実 tailnet 名"
  "実 IP 帯"
  "実 Bot 名"
  "実 Bot 名"
  "実組織名"
  "利用事業者名"
  "実アカウント名"
  "Discord Webhook URL"
  "Slack Webhook URL"
  "秘密鍵ヘッダ"
  "GitHub トークン形式"
  "GitHub トークン形式"
  "AWS アクセスキー形式"
  "Discord Bot トークン形式"
)
patterns=(
  "$name_pat"
  "tail""df0a89"
  "100"'\.64\.1\.'
  "lol""testbot"
  "lol""bot"
  "ma""bu-bots"
  "Cono""Ha"
  "i-""ma""bu"
  "discord"'\.com/api/webhooks/[0-9]+'
  "hooks"'\.slack\.com/services/[A-Z0-9]+'
  "BEGIN [A-Z ]*PRIVATE"" KEY"
  "ghp""_[A-Za-z0-9]{20,}"
  "github""_pat_[A-Za-z0-9_]{20,}"
  "AKIA""[0-9A-Z]{16}"
  '[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}'
)

status=0
if [ "${1:-}" = "--history" ]; then
  # 📨 全履歴: 全コミットの差分とメッセージを対象にする (author/committer の
  # メタデータは対象外。ロックファイルは作業ツリー検査と同様に除外)。
  # 履歴に混入した場合は、公開前に履歴書き換えか新規リポジトリ化が必要。
  if ! history="$(git log --all --pretty=format:'%s%n%b' -p -U0 -- . ':(exclude)*bun.lock')"; then
    echo "check-public: git log に失敗したため検査できません" >&2
    exit 2
  fi
  for i in "${!patterns[@]}"; do
    # 🔐 一致行は表示せず、種別だけを知らせる
    if printf '%s\n' "$history" | grep -qE -- "${patterns[$i]}"; then
      echo "check-public: 履歴に「${labels[$i]}」の一致があります。公開前に除去 (履歴書き換え) してください" >&2
      status=1
    else
      rc=$?
      # 💡 grep のエラー（終了コード2以上）を「一致なし」と黙殺しない
      if [ "$rc" -gt 1 ]; then
        echo "check-public: 履歴検査で grep が失敗しました（種別: ${labels[$i]}）" >&2
        status=2
      fi
    fi
  done
else
  # 📌 対象: 引数があればそれ、無ければリポジトリ全体
  if [ "$#" -gt 0 ]; then
    targets=("$@")
  else
    targets=(".")
  fi
  for i in "${!patterns[@]}"; do
    # 📁 -I: バイナリ除外 / -l: ファイル名だけ表示（一致行＝検出値を出さない）
    # 生成物・依存・ロックファイルは対象外
    files="$(grep -RIlE \
        --exclude-dir=node_modules \
        --exclude-dir=web-dist \
        --exclude-dir=dist \
        --exclude-dir=.git \
        --exclude=bun.lock \
        --exclude=assets.generated.ts \
        -e "${patterns[$i]}" -- "${targets[@]}")"
    rc=$?
    if [ "$rc" -eq 0 ]; then
      while IFS= read -r f; do
        echo "check-public: $f に「${labels[$i]}」の一致があります。公開前に除去してください" >&2
      done <<EOF
$files
EOF
      status=1
    elif [ "$rc" -gt 1 ]; then
      # 💡 grep のエラーを「一致なし」と黙殺しない
      echo "check-public: grep が失敗しました（種別: ${labels[$i]}）" >&2
      status=2
    fi
  done
fi

if [ "$status" -eq 0 ]; then
  echo "check-public: OK (個人情報・秘密情報のパターンは見つかりませんでした)"
fi
exit "$status"
