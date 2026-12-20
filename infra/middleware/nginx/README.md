# Nginx静态服务配置

当前实际使用：docker/Dockerfile复制本目录nginx.conf。仅提供前端静态资源与healthz，现阶段没有API反向代理。新增平台API或管理后台代理须单独列契约和验证。

## 前端容器（frontend.conf.template）

web 和 admin-web 的镜像把 `frontend.conf.template` 放进 nginx，`/api/` 转给平台接口，带 `X-Real-IP` 和 `X-Forwarded-Proto`。每个回应都带防嵌入、防类型猜测的安全头，不显示 nginx 版本。

## 启用 https（FT01）

正式上线要用 https，否则登录凭证在网络上是明文。步骤：

1. 向公司 IT 要服务器证书，放到宿主机目录，文件名 `server.crt`、`server.key`。
2. 容器挂载这个目录到 `/etc/nginx/certs`（只读），开放 443 端口。
3. 用 `frontend-https.conf.example` 替换容器里的 `/etc/nginx/templates/default.conf.template`（挂载或改 Dockerfile 的 COPY）。80 端口会自动跳到 https。
4. 平台接口看到 `X-Forwarded-Proto: https`（且请求来自可信代理）时，登录 Cookie 自动只走加密连接；也可设 `COOKIE_SECURE=true` 强制。
