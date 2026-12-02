#!/bin/sh
# 一键准备 compose 挂载所需的宿主机目录/文件（幂等，可反复跑）
# 用法：在仓库根目录执行  sh init-drpy-docker.sh
set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
DST="$ROOT/drpy-node"

mkdir -p "$DST/config" "$DST/json" "$DST/jx" "$DST/plugins" "$DST/spider"

# 首次部署：把仓库自带内容灌进挂载目录（不覆盖已有文件）
for d in config json jx spider; do
  if [ -z "$(ls -A "$DST/$d" 2>/dev/null)" ] && [ -d "$ROOT/$d" ]; then
    cp -a "$ROOT/$d/." "$DST/$d/"
  fi
done

# 这两个必须是文件，不能让 docker 自动建成目录
[ -f "$DST/.plugins.js" ] || cp "$ROOT/.plugins.example.js" "$DST/.plugins.js"

if [ ! -f "$DST/.env" ]; then
  cp "$ROOT/.env.development" "$DST/.env"
  # 覆盖后镜像里调好的两项会丢，必须补回来
  sed -i 's|^VIRTUAL_ENV[[:space:]]*=[[:space:]]*$|VIRTUAL_ENV=/app/.venv|' "$DST/.env"
  sed -i 's|^ENABLE_TERMINAL=0|ENABLE_TERMINAL=1|' "$DST/.env"
fi

echo "挂载目录已就绪：$DST"
ls -ld "$DST/.env" "$DST/.plugins.js" "$DST/config" "$DST/plugins" "$DST/spider"
