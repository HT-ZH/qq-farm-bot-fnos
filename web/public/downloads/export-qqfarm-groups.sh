#!/bin/bash
# 批量导出多个微信群里的「QQ经典农场」小程序分享链接（跨群按 uid 去重）
# 用法：
#   1) 编辑同目录的 groups.txt（一行一个群名），然后运行：
#        sudo ~/qqfarm-export/export-qqfarm-groups.sh
#   2) 或直接传群名参数（覆盖 groups.txt）：
#        sudo ~/qqfarm-export/export-qqfarm-groups.sh "示例群1" "示例群2"
#   3) 指定输出文件路径：
#        OUT_FILE=~/Downloads/my-farm.txt sudo -E ~/qqfarm-export/export-qqfarm-groups.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BIN="$HERE/qqfarm-export"
GROUPS_FILE="${GROUPS_FILE:-$HERE/groups.txt}"

# 如不想用 groups.txt，也可以直接在这里写群名数组 WECHAT_GROUPS（非空时优先于 groups.txt）：
WECHAT_GROUPS=(
  # "示例群1"
  # "示例群2"
)

if [[ ! -x "$BIN" ]]; then
  echo "找不到可执行文件：$BIN" >&2
  exit 1
fi

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "外部扫描微信内存需要 sudo 权限，正在提权…"
  exec sudo -E "$0" "$@"
fi

REAL_USER="${SUDO_USER:-$(whoami)}"
REAL_HOME="$(eval echo "~$REAL_USER")"
OUT_FILE="${OUT_FILE:-$REAL_HOME/Downloads/qqfarm-share.txt}"

ARGS=(-out "$OUT_FILE")
if [[ $# -gt 0 ]]; then
  for g in "$@"; do
    ARGS+=(-group "$g")
  done
elif [[ ${#WECHAT_GROUPS[@]} -gt 0 ]]; then
  for g in "${WECHAT_GROUPS[@]}"; do
    ARGS+=(-group "$g")
  done
elif [[ -f "$GROUPS_FILE" ]]; then
  ARGS+=(-groups-file "$GROUPS_FILE")
else
  echo "请先在 $GROUPS_FILE 里填入微信群名，或在命令行传入群名。" >&2
  exit 1
fi

exec "$BIN" "${ARGS[@]}"
