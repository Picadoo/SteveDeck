# syntax=docker/dockerfile:1
# ===================== 构建阶段 =====================
FROM node:22-slim AS build
RUN corepack enable
WORKDIR /app

# 先拷贝各包清单，最大化利用层缓存
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml .npmrc tsconfig.base.json ./
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/engine/package.json ./packages/engine/
COPY packages/ui/package.json ./packages/ui/
COPY apps/desktop/package.json ./apps/desktop/
COPY apps/mobile/package.json ./apps/mobile/
COPY apps/android/package.json ./apps/android/

# 补丁文件（pnpm patchedDependencies 需要，否则 install 报 ENOENT）
COPY patches ./patches/

# 安装引擎 + 网页客户端的依赖（含 protocol）
RUN pnpm install --frozen-lockfile --filter @mcbot/engine... --filter @mcbot/ui...

# 拷贝源码并构建 protocol → engine → ui（网页客户端随引擎一起出，手机浏览器零安装直连）
COPY packages/protocol ./packages/protocol
COPY packages/engine ./packages/engine
COPY packages/ui ./packages/ui
RUN pnpm --filter @mcbot/protocol build && pnpm --filter @mcbot/engine build && pnpm --filter @mcbot/ui build

# 生成自包含部署目录（仅生产依赖）
RUN pnpm --filter @mcbot/engine deploy --prod --legacy /app/deploy

# ===================== 运行阶段 =====================
FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV MCBOT_DATA_DIR=/data
ENV PORT=8723
# 容器内必须绑 0.0.0.0：引擎默认 127.0.0.1 会让端口映射够不着（镜像级兜底，compose 同名变量可覆盖）
ENV ENGINE_HOST=0.0.0.0

# --chown 随 COPY 落盘（RUN chown -R 会把整个 /app 再复制一层，镜像白翻倍）
COPY --from=build --chown=node:node /app/deploy /app
# 网页客户端构建产物：引擎检测到 MCBOT_UI_DIST 即在根路径直出（手机浏览器/扫码直连）
COPY --from=build --chown=node:node /app/packages/ui/dist /app/ui-dist
ENV MCBOT_UI_DIST=/app/ui-dist
# 非 root 运行（node 镜像自带 uid=1000 的 node 用户）；/data 卷须归它所有才能写配置/令牌。
# 注意：从旧版（root 运行）升级的已有卷需手动一次 chown：docker run --rm -v <卷名>:/data alpine chown -R 1000:1000 /data
RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 8723
VOLUME ["/data"]

# 健康检查（Node 22 自带 fetch）
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+ (process.env.PORT||8723) +'/health').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/bin/serve.js"]
