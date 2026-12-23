#!/usr/bin/env bash
# 📌 公開前チェックはモノレポ共通スクリプトに委譲する (このパッケージだけを対象にする)。
set -u
pkg_dir="$(cd "$(dirname "$0")/.." && pwd)"
exec bash "$pkg_dir/../../scripts/check-public.sh" "$pkg_dir"
