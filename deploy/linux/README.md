# Debian 12 服务器部署说明

本部署方案使用仓库根目录的 `docker-compose.server.yml`（本地开发/构建使用 `docker-compose.local.yml`），包含 6 个纯生产服务（复用 5 个镜像），全部持久化数据挂载在部署目录下的相对路径 `./data/`。

## 1. 服务与网络边界

| 服务 | 镜像 | 对外端口映射 | 持久化路径（相对路径） |
|---|---|---|---|
| `database` | `postgis/postgis:16-3.5`（独立镜像） | **不映射**（仅内网 `5432`） | `./data/postgres` |
| `ovality-timeseries` | `influxdb:2.9.1`（独立镜像） | **不映射**（仅内网 `8086`） | `./data/influxdb/data`、`./data/influxdb/config` |
| `backend` | `huiyanzhijian-backend:latest` | `0.0.0.0:4192 -> 4192` | `./data/evidence`、`./data/archive` |
| `web` | `huiyanzhijian-web:latest` | `0.0.0.0:4181 -> 80` | — |
| `admin-web` | `huiyanzhijian-admin-web:latest` | `0.0.0.0:4182 -> 80` | — |
| `collector` | `huiyanzhijian-backend:latest`（复用） | **不映射**（仅出站采集与内网上报） | `./data/collector` |

- 对外通过服务器主机 IP 访问 `4181`（业务前台）、`4182`（管理后台）、`4192`（平台 API）。
- 容器内可经宿主机网络正常访问外部设备接口（如 `http://192.168.1.172:8100`）；`backend` 已配置 `extra_hosts: ["host.docker.internal:host-gateway"]`，如需访问宿主机本机服务也可使用该域名。
- `database`、`ovality-timeseries` 与 `collector` 仅在内部网络通信，不向宿主机暴露端口。

## 2. 首次部署步骤（Debian 12，以 `root` 执行）

1. 如果尚未安装 Docker 与 Compose v2，使用 `交付包/tools/` 离线工具包安装：
   ```bash
   cd /path/to/tools
   bash install-tools.sh --with-node
   ```
2. 导入所需 5 个 Docker 镜像（`postgis/postgis:16-3.5`、`influxdb:2.9.1`、`huiyanzhijian-backend:latest`、`huiyanzhijian-web:latest`、`huiyanzhijian-admin-web:latest`），或在联网构建机上运行 `--build`。
3. 在项目根目录执行一键初始化与启动（脚本幂等，不要求宿主机预先安装 Node.js）：
   ```bash
   cd /path/to/huiyanzhijian
   bash deploy/linux/init-server.sh
   ```
   若需现场构建业务镜像：
   ```bash
   bash deploy/linux/init-server.sh --build
   ```
4. 查看初始登录账号密码：
   ```bash
   cat runtime/b1/access.json
   ```

## 3. 日常启停与备份

```bash
# 查看状态
docker compose --env-file runtime/stack.env -f docker-compose.server.yml ps

# 启动 / 停止 / 重启
docker compose --env-file runtime/stack.env -f docker-compose.server.yml start
docker compose --env-file runtime/stack.env -f docker-compose.server.yml stop
docker compose --env-file runtime/stack.env -f docker-compose.server.yml restart

# 备份（建议先停写或定期对 PostgreSQL 做 pg_dump）
tar -czf backup-$(date +%Y%m%d).tar.gz data/ runtime/b1/ runtime/ts01/ runtime/stack.env runtime/inspur/
```

> 请勿在运行状态下直接删除 `./data/` 目录或将 `./data/`、`./runtime/` 提交到 Git。
