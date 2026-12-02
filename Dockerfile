# 构建阶段
FROM node:22-alpine AS builder

WORKDIR /app

# 构建阶段不下载 Chrome：浏览器运行在 runner 里，builder 的 ~/.cache/puppeteer 不会被 COPY 过去，
# 下载下来纯浪费时间，且国内网络极易在这里卡死/超时失败
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

COPY . /app
RUN rm -rf drpy-node-admin drpy-node-bundle drpy-node-mcp drpy2-quickjs && \
    rm -rf examples install soft .nomedia .vercelignore package-bundle.js package.js package.py vercel.json && \
    sed -i 's|const shell = os.platform() === '"'"'win32'"'"' ? '"'"'powershell.exe'"'"' : '"'"'bash'"'"'|const shell = os.platform() === '"'"'win32'"'"' ? '"'"'powershell.exe'"'"' : '"'"'sh'"'"'|' controllers/admin/terminalController.js && \
    cp /app/.plugins.example.js /app/.plugins.js && \
    rm -f /app/.plugins.example.js && \
    mkdir -p plugins && \
    cp /app/.env.development /app/.env && \
    rm -f /app/.env.development && \
    sed -i 's|^VIRTUAL_ENV[[:space:]]*=[[:space:]]*$|VIRTUAL_ENV=/app/.venv|' /app/.env && \
    sed -i 's|^ENABLE_TERMINAL=0|ENABLE_TERMINAL=1|' /app/.env && \
    echo '{"ali_token":"","ali_refresh_token":"","quark_cookie":"","uc_cookie":"","bili_cookie":"","thread":"10","enable_dr2":"1","enable_py":"2"}' > /app/config/env.json

RUN apk add --no-cache make python3 py3-pip build-base
RUN corepack enable && yarn && yarn add puppeteer@25.0.4

RUN mkdir -p /tmp/drpys && \
    cp -r /app/. /tmp/drpys/


# 运行器阶段
FROM alpine:latest AS runner

WORKDIR /app
COPY --from=builder /tmp/drpys/. /app
ENV TZ=Asia/Shanghai

# 安装nodejs + curl（compose 的 healthcheck 依赖 curl，镜像里没有就会永久 unhealthy）
RUN apk add --no-cache nodejs curl

# 安装php8
RUN apk add --no-cache \
    php83 \
    php83-cli \
    php83-curl \
    php83-mbstring \
    php83-xml \
    php83-pdo \
    php83-pdo_mysql \
    php83-pdo_sqlite \
    php83-openssl \
    php83-sqlite3 \
    php83-json
RUN ln -sf /usr/bin/php83 /usr/bin/php

# 安装python3（alpine 的 venv/ensurepip 由 python3+py3-pip 覆盖，插件级 venv 依赖它）
# 与 ffmpeg（cctv-h5e / hongguo-bridge 等解密插件的运行依赖）
RUN apk add --no-cache python3 \
    py3-pip \
    py3-setuptools \
    py3-wheel \
    ffmpeg
# lxml 在 linux/arm64(musl) 没有预编译 wheel，会回退源码编译；
# 缺 libxml2-dev/libxslt-dev 就是 CI 里那句
#   "Error: Please make sure the libxml2 and libxslt development packages are installed."
# 装临时构建依赖，pip 完立刻 del，镜像里只留运行时库
RUN apk add --no-cache --virtual .pybuild gcc musl-dev libxml2-dev libxslt-dev && \
    python3 -m venv /app/.venv && \
    . /app/.venv/bin/activate && \
    pip3 install --no-cache-dir -r /app/spider/py/base/requirements.txt && \
    apk del .pybuild

# Chromium：puppeteer 自带浏览器不在镜像里，不装就报 Could not find Chrome
# 容器内是 root，不加 --no-sandbox 会被 chrome 直接拒绝启动，用 wrapper 注入
RUN apk add --no-cache chromium nss freetype harfbuzz ca-certificates ttf-freefont \
    && printf '#!/bin/sh\nexec /usr/lib/chromium/chrome --no-sandbox --disable-dev-shm-usage --disable-gpu "$@"\n' \
       > /usr/local/bin/chromium-nosandbox \
    && chmod +x /usr/local/bin/chromium-nosandbox
ENV PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium-nosandbox \
    CHROME_PATH=/usr/local/bin/chromium-nosandbox \
    PUPPETEER_SKIP_DOWNLOAD=true

EXPOSE 5757
# 镜像自带健康检查：CI 冒烟与 docker run 都能直接判活
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
    CMD curl -fsS http://127.0.0.1:5757/ >/dev/null || exit 1
CMD ["node", "index.js"]
