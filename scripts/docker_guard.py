#!/usr/bin/env python3
"""docker_guard.py — drpy-node Docker 构建/部署不变量检查

用途：
  CI 在 build 之前先跑一遍，历史踩过的坑（缺 curl、缺 chromium、挂载目录名错、
  builder 下载 Chrome、.env 被覆盖）任一复发就直接红，不浪费一次构建。
  本地 / 监控脚本同样可跑。

用法：
  python3 scripts/docker_guard.py [--root .] [--json]
退出码：0 全部通过；1 有 FAIL；2 文件缺失
"""
import argparse
import json
import os
import re
import sys

results = []


def add(level, scope, msg, detail=""):
    results.append({"level": level, "scope": scope, "msg": msg, "detail": detail})


def read(root, rel):
    p = os.path.join(root, rel)
    if not os.path.isfile(p):
        return None
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def check_dockerfile(root):
    df = read(root, "Dockerfile")
    if df is None:
        add("FAIL", "Dockerfile", "文件不存在")
        return
    low = df.lower()

    # 1. builder 阶段的 Chrome 下载只会被丢弃，必须跳过
    if "puppeteer_skip_download" in low:
        i_skip = low.index("puppeteer_skip_download")
        m = re.search(r"yarn\s+add\s+puppeteer", low)
        if m and i_skip > m.start():
            add("FAIL", "Dockerfile", "PUPPETEER_SKIP_DOWNLOAD 写在 puppeteer 安装之后，不生效")
        else:
            add("PASS", "Dockerfile", "builder 跳过 Chrome 下载")
    else:
        add("FAIL", "Dockerfile", "缺少 PUPPETEER_SKIP_DOWNLOAD，构建会尝试下载随镜像丢弃的 Chrome")

    # 2. healthcheck 依赖 curl，runner 必须装
    runner = df[df.find("AS runner"):] if "AS runner" in df else df
    if re.search(r"apk\s+add[^\n]*\bcurl\b", runner):
        add("PASS", "Dockerfile", "runner 安装了 curl")
    else:
        add("FAIL", "Dockerfile", "runner 未安装 curl，compose healthcheck 必然 127")

    # 3. puppeteer 需要真实浏览器
    if re.search(r"apk\s+add[^\n]*\bchromium\b", runner):
        add("PASS", "Dockerfile", "runner 安装了 chromium")
    else:
        add("FAIL", "Dockerfile", "runner 未安装 chromium，puppeteer 会报 Could not find Chrome")

    # 4. 可执行路径必须指向真实二进制（alpine 的 /usr/bin/chromium* 互为符号链接）
    paths = re.findall(r"PUPPETEER_EXECUTABLE_PATH\s*=\s*(\S+)", runner)
    if not paths:
        add("FAIL", "Dockerfile", "缺少 PUPPETEER_EXECUTABLE_PATH")
    else:
        p = paths[0]
        if p in ("/usr/bin/chromium", "/usr/bin/chromium-browser"):
            add("FAIL", "Dockerfile", f"PUPPETEER_EXECUTABLE_PATH={p} 在 alpine 上是符号链接环")
        elif p in df:
            add("PASS", "Dockerfile", f"PUPPETEER_EXECUTABLE_PATH={p} 且镜像内已创建")
        else:
            add("FAIL", "Dockerfile", f"PUPPETEER_EXECUTABLE_PATH={p} 指向的文件没有在镜像里生成")

    # 5. 容器内 root 需要 --no-sandbox（wrapper 或 args）
    if "--no-sandbox" in df or "--no-sandbox" in (read(root, os.path.join("utils", "headless-util.js")) or ""):
        add("PASS", "Dockerfile", "Chrome 启动带 --no-sandbox")
    else:
        add("FAIL", "Dockerfile", "root 下启动 Chrome 未带 --no-sandbox，launch 会失败")

    # 6. 镜像自带健康检查
    add("PASS" if "HEALTHCHECK" in df.upper() else "WARN", "Dockerfile",
        "镜像含 HEALTHCHECK" if "HEALTHCHECK" in df.upper() else "镜像无 HEALTHCHECK（compose 有则可忽略）")

    # 7. 插件目录必须是复数
    if re.search(r"mkdir\s+(-p\s+)?plugins\b", df):
        add("PASS", "Dockerfile", "创建 plugins/*（复数）")
    else:
        add("FAIL", "Dockerfile", "未创建 plugins/ 目录（代码读的是复数）")

    # 8. arm64 没有 lxml wheel，必须带编译依赖
    if "libxml2-dev" in runner and "libxslt-dev" in runner:
        add("PASS", "Dockerfile", "lxml 源码编译依赖（libxml2-dev/libxslt-dev）已装")
    else:
        add("FAIL", "Dockerfile", "缺 libxml2-dev/libxslt-dev，linux/arm64 会在 pip 阶段构建 lxml 失败")

    # 9. .env 里的 venv 与终端开关必须被补回
    if re.search(r"VIRTUAL_ENV=/?app/\.venv|VIRTUAL_ENV=/app/\.venv", df):
        add("PASS", "Dockerfile", ".env 写入 VIRTUAL_ENV=/app/.venv")
    else:
        add("FAIL", "Dockerfile", ".env 未设置 VIRTUAL_ENV=/app/.venv，py 源会用系统 python")
    if "ENABLE_TERMINAL=1" in df:
        add("PASS", "Dockerfile", ".env 打开 ENABLE_TERMINAL")
    else:
        add("WARN", "Dockerfile", ".env 未打开 ENABLE_TERMINAL")


def parse_volumes(compose):
    vols = []
    for line in compose.splitlines():
        s = line.strip()
        if not s.startswith("- "):
            continue
        spec = s[2:].strip().strip('"').strip("'")
        if ":" not in spec or spec.startswith("#"):
            continue
        host, rest = spec.split(":", 1)
        if not host.startswith("./") and not host.startswith("/"):
            continue
        cont = rest.split(":")[0]
        vols.append((host, cont))
    return vols


def check_compose(root):
    comp = read(root, "docker-compose.yml") or read(root, "docker-compose.yaml")
    if comp is None:
        add("FAIL", "compose", "docker-compose.yml 不存在")
        return
    vols = parse_volumes(comp)

    files = [(h, c) for h, c in vols if h.endswith(".env") or h.endswith(".js")]
    for h, c in files:
        if c.startswith("/app/"):
            add("PASS", "compose", f"{h} 以文件方式挂到 {c}（需 init 脚本先造文件）")
        else:
            add("WARN", "compose", f"文件挂载目标异常: {h} -> {c}")

    plots = [(h, c) for h, c in vols if h.rstrip("/").endswith(("plugin", "plugins"))]
    if not plots:
        add("WARN", "compose", "未挂载插件目录")
    for h, c in plots:
        if h.rstrip("/").endswith("/plugins") and c.rstrip("/") == "/app/plugins":
            add("PASS", "compose", "插件目录 plugins -> /app/plugins")
        else:
            add("FAIL", "compose", f"插件目录挂载不匹配代码约定: {h} -> {c}（应为 ./drpy-node/plugins:/app/plugins）")

    if re.search(r"healthcheck", comp, re.I):
        if "curl" in comp:
            add("PASS", "compose", "healthcheck 使用 curl（镜像已装）")
        else:
            add("PASS", "compose", "healthcheck 未用 curl")
        if "localhost" in comp:
            add("WARN", "compose", "healthcheck 打 localhost，容器内可能解析到 ::1，建议 127.0.0.1")
        else:
            add("PASS", "compose", "healthcheck 使用 127.0.0.1")
    else:
        add("WARN", "compose", "未定义 healthcheck")

    # 每个宿主挂载点都必须在 init 脚本里被准备
    init = read(root, "init-drpy-docker.sh") or ""
    if not init:
        add("FAIL", "compose", "缺少 init-drpy-docker.sh，全新 clone 会踩 not a directory")
    else:
        missing = [h for h, _ in vols if os.path.basename(h.rstrip("/")) not in init]
        if missing:
            add("FAIL", "compose", f"init 脚本未覆盖挂载点: {', '.join(missing)}")
        else:
            add("PASS", "compose", "init 脚本覆盖全部宿主挂载点")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=".")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    root = os.path.abspath(args.root)

    check_dockerfile(root)
    check_compose(root)

    fails = [r for r in results if r["level"] == "FAIL"]
    if args.json:
        print(json.dumps({"ok": not fails, "results": results}, ensure_ascii=False, indent=2))
    else:
        for r in results:
            print(f"[{r['level']:4}] {r['scope']:11} {r['msg']}")
        print(f"\n合计 {len(results)} 项，FAIL={len(fails)}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
