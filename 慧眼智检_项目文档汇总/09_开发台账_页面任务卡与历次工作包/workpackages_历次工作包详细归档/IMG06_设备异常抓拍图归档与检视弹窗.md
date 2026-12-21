# IMG06 设备异常抓拍图采集归档与 AOI 双态检视弹窗工作包

## 1. 背景与目标

针对“异常记录与图片”弹窗此前仅展示数值比例条（提示“未提供局部尺寸或照片”）的问题，遵循 [docs/04_数据库设计.md](../04_数据库设计.md)（`M04` 证据文件归属）、[docs/15_模拟器与真实设备统一接入契约.md](../15_模拟器与真实设备统一接入契约.md)（`I09` `POST /api/v1/evidence` 先传证据后传或异步关联测量记录）及 `contracts/openapi/device-ingestion.v1.openapi.json`（`EvidenceMetadata` / `EvidenceResponse`），打通“现场设备/模拟器 HTTP 抓拍图拉取 → 平台校验归档 → 前台工业 AOI 双态检视弹窗”完整闭环，同时保持 `measurement_record.payload_hash` 与历史不可变性。

## 2. 涉及模块与核心设计

1. **`M04` 测量与证据归档（`apps/platform/` + `023_m04_evidence_file.sql`）**：
   - 新增只增迁移 `apps/platform/db/migrations/023_m04_evidence_file.sql`，建立 `m04.evidence_file` 表及复合索引 `(factory_id, source_device_id, data_environment, source_record_key)`，授予 `hy_runtime` 最小 `SELECT, INSERT, UPDATE` 权限（不改任何历史迁移）。
   - `apps/platform/modules/m04-measurements/evidence.ts` 与 `composition/main.ts`：
     - 实现 `POST /api/v1/evidence`（`multipart/form-data`，最大 `8 MiB`，独立限流桶 `evidence:<device>` `600/min` 防挤占测量/心跳额度）。
     - 在数据库事务外完成 SHA-256 摘要比对、PNG/JPEG 魔数与完整块结构校验（PNG IHDR/IDAT/IEND + CRC32 校验、JPEG SOF/SOS/EOI 结构与尺寸上限校验）及内容寻址原子落盘；失败或冲突自动清理孤儿临时文件；同 `upload_id` 严格幂等去重，元数据或 `captured_at` 冲突返回 `409 EVIDENCE_PAYLOAD_CONFLICT`。
     - `MeasurementApi.ingest` 支持校验非空 `evidence_refs`（核对存在性、`AVAILABLE` 状态及设备/环境/`source_record_key` 作用域一致，`OVALITY` 拒绝图像引用）。
     - `GET /api/v1/measurements` 通过批量 `UNNEST` 关联注入布尔标识 `has_image` 与 `vendor_pic_path`（不修改 `raw_payload` 与 `payload_hash`）。
     - `GET /api/v1/measurements/:id/image` 校验人员会话与 `X-Enabled-Metrics` 指标范围后同源流式返回图像（`Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff`）。
   - Docker 持久化：`docker/B1.backend.Dockerfile` 与 `docker/b1.compose.yaml` 新增命名卷 `b1-evidence:/var/lib/huiyan/evidence`。
2. **`M08` 浪潮铜丝间隙/搭盖率 HTTP 适配器（`adapters/inspur/http/`）**：
   - 新增 `image-sync.cjs` 并集成至 `auto-collector.cjs` 与 `collector.cjs`：支持同源完整 `http(s)://...` URL 与相对 `baseUrl` 路径两种 `buildPicPath` 形式（可选 `imageBaseUrl` / `allowedImageHosts` 白名单防 SSRF，跨源静态端口绝不透传主接口鉴权头）。
   - 遇到空路径、设备本机未映射的 Windows 盘符路径（如 `D:\...`）或 `404` 自动标记跳过，遇到网络超时/`5xx`/`429` 按指数退避异步重试，**后台异步队列执行，绝不阻塞测量数据入库与设备心跳续期**。
3. **`4196` 设备模拟器（`tools/simulator/`）**：
   - `vendor-http.ts` / `web-server.ts` / `client.ts`：为超限异常的 `WIRE_GAP` 与 `SHIELD_OVERLAP_RATE` 样本生成确定性 `560×240` AOI 铜丝间隙/搭盖缺陷 PNG 图像，暴露 `GET /sys/copperStrip/pic/:recordId.png` 并在投递队列中自动调用 `syncRecordEvidence` 上传至平台 `/api/v1/evidence`（保留幂等重试状态表）。
4. **`M10` 业务前台双态检视弹窗（`apps/web/src/live/DefectExamples.tsx`、`defect-examples.css`）**：
   - 升级为 `920px` 工业 AOI 宽弹窗（单一 `关闭` 出口，无横向滚动条）：通过 `api.requestBlob`（携带 `X-Enabled-Metrics` 请求头）加载图像，支持 `放大查看 / 适应窗口` 及 `查看实值比例对照` 双态切换。
   - 严格区分数据来源环境：`REAL` 现场记录标明 `设备现场抓拍`；`SIMULATED` 记录诚实标明 `接口归档图像` 与 `非现场相机实拍外观证明`；无图记录或图像读取异常时自动无损回退至 `DefectRecordGraphic` 实值比例图，绝不渲染破损图标或伪造通用照片；`OVALITY` 与 `SHEATH_THICKNESS` 保持无图像入口。

## 3. 验证结果与三级口径登记

- **存量数据库无损迁移验证**：本机库 `26,827` 条存量测量记录在执行 `023_m04_evidence_file.sql` 前后条数与全表 `payload_hash` MD5 摘要（`f1df410c1afb2e36e078868eea9c4624`）完全一致。
- **自动化测试与构建**：
  - `tests/odm01/*.test.cjs` + `tests/odm02/reliability.test.cjs`：33 项测试通过（含 URL 解析、SSRF 拦截、Windows 本地路径跳过与异步上传测试）。
  - `tests/backend/img06-evidence.test.ts`：独立 PostgreSQL 端到端上传、幂等冲突、截断 PNG 拒收、`evidence_refs` 校验、指标作用域隔离及 16 并发压测全部通过（`0` 个 `500/503`）。
  - `apps/web`（427 项测试）、`apps/admin-web`（19 项测试）及四端 `build` 全部零错误通过。
- **真实浏览器核验（`4181`）**：
  - `1600×960` 与 `1280×800` 视口实测任务 `202612020003` 异常记录弹窗：第 1 条有图记录完整渲染 `560×240` 归档图像、缩放与 SVG 对照切换正常；第 2 条无图记录平滑回退 SVG 实值对照图；全程 `0` Console/Page Error。
- **三级验收口径与现场待确认项**：
  - **UI 模拟 / API 真实后端**：已验证通过（自测通过待用户验收，未冻结）。
  - **HW 浪潮现场真机**：待现场联调确认浪潮设备 `buildPicPath` 实际输出的 HTTP 静态目录地址（若现场设备初期返回 `D:\...` 本机路径，系统已安全降级为实值比例图且不影响测量数据入库，待现场开启 Nginx/静态目录映射配置 `imageBaseUrl` 后即可自动拉取归档真机抓拍图）。
