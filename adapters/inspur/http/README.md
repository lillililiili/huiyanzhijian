# ODM01 浪潮 HTTP 接入

两项设备源统一使用用户提供的 HTTP 分页查询格式。源设备返回供应商字段，M08 转为平台接收 1.0；M04 继续负责权限、任务/规则校验、持久化及逐条回执。无需重写前端或原有接收 API。

交付边界（2026-11-02用户再次确认）：搭盖率、铜丝间隙均采购完整ODM设备，本方只做中心侧HTTP数据接入和业务绑定。本目录独立采集器属于中心侧适配程序，不要求新增现场边缘设备；Go现场端仍属于不圆度设备的独立范围。

## 两种宿主，共用实现
- 模拟器：新 DG/JX 样本在 SQLite 同事务保存设备响应和平台出站包。DeviceClient 先通过 HTTP 查询回读设备响应，再用本目录 contract/client 映射和发送。CLI 没有Web服务时开启短生命周期的只读回环 HTTP 源；Web服务使用4196的设备端点。不会在查询失败时降级直接推送。
- 独立 M08 采集器：`node adapters/inspur/http/collector.cjs <配置文件>`。一次拉取配置的闭合时间窗，SQLite持久化出站包，逐条回执后改状态。再次运行同一配置/队列可补传和补取迟到样本。按固定任务/lineId建立一个队列，换任务使用新队列；不可把全部设备历史套到当前任务。当前是有界采集命令，未交付常驻调度和配置网页。

真实配置尚未齐全，示例中的 `confirmed:false` 会阻止 REAL 启动。确认后填写 `confirmationReference`，明确接口方式、地址、路径、时间字段及偏移、比例和单位、鉴权环境变量，再做HW验证。不要仅为绕过检查修改 confirmed。

```json
{
  "metric": "SHIELD_OVERLAP_RATE",
  "environment": "REAL",
  "confirmed": false,
  "confirmationReference": "",
  "baseUrl": "http://DEVICE-HOST:PORT",
  "method": "POST",
  "path": "/sys/copperStrip/getRealTimeData",
  "percentScale": "UNKNOWN",
  "gapUnit": "UNKNOWN",
  "timezoneOffsetMinutes": 480,
  "sampleTimeField": "dataCreateTime",
  "headerEnv": {},
  "platformUrl": "http://127.0.0.1:4192",
  "platformTokenEnv": "DEVICE_TOKEN",
  "deviceId": "待填写设备ID",
  "lineId": "待填写供应商生产编号",
  "expectedTaskId": "待填写当前平台任务ID",
  "startTime": "2026-11-02 00:00:00",
  "endTime": "2026-11-02 00:01:00",
  "limit": 100,
  "queueFile": "runtime/inspur/device-task.sqlite"
}
```

间隙配置 metric=`WIRE_GAP`，path原件建议值`/sys/copperStrip/getGapRealTimeData`待确认，采集器固定查询`dataType:GAP`。PITCH只保留接口类型识别，不作为间隙值；模拟器当前不生成节距数据，查询PITCH为空。POST/时区/时间字段仅示例，非已批准现场参数。

`headerEnv` 将请求头名映射到环境变量名，例如 `{"Authorization":"INSPUR_AUTHORIZATION"}`，环境变量值包含现场确认的完整头值；不把密钥写在配置/证据。认证可以为空仅当设备协议明确无鉴权。真实设备来源与模拟设备使用不同平台凭据和设备档案。

## 模拟器查询
正常查询请求体严格为 `lineId,startTime,endTime,limit,page`；间隙追加`dataType`。page从1开始，limit为1～500，日期为`yyyy-MM-dd HH:mm:ss`，count是完整筛选总数。响应为`code,msg,data,success,timestamp,count`。固定时间窗内按采样毫秒、记录ID稳定排序。

模拟约定（TEST_ONLY）：POST、UTC+08:00、dataCreateTime为采样毫秒、buildPercent百分数、buildWidth毫米。模拟器共用一个地址承载多台设备，因此附加`X-Sim-Device-Id`与`Authorization: Bearer <SIM_VENDOR_TOKEN>`头；不扩展厂家JSON。令牌只用于模拟器设备源，默认启动时随机生成供本机子进程使用；外部M08需要显式配置SIM_VENDOR_TOKEN。真实设备各自地址/鉴权以现场确认配置替换，不发送模拟专用头。

来源lineId在模拟中等于本次capture_session_id，并在本地context绑定原task/binding；它不是盘号/工单号。生产lineId由配置显式映射，绝不按同名推断。

## 字段、有效性和限制
- 搭盖率只取buildPercent；null不从buildWidth/stripWidth补算。比例UNKNOWN则保留原文、INVALID/null；比例PERCENT不缩放，FRACTION精确移小数点两位。
- GAP只取buildWidth；单位UNKNOWN则INVALID/null。mm/cm/m显式转成平台mm，超出平台14位整数/10位小数能力标INVALID，不四舍五入到边界。
- dataCreateTime和dataDate+dataTime是可选明确时间来源；createTime不代替采样时间。全部供应商时间、原始编号、图片路径、控制状态和公差均保留于vendor_record_json；不把控制状态解释为质量结论，不把公差改为平台规则。
- 无来源质量字段，因此source_quality_result固定NOT_EVALUATED；由任务冻结规则判定。模拟器预设检出对比使用本地simulation_result，不能冒充设备上报PASS/FAIL。
- 实测主字段（`GAP` 的 `buildWidth`、`OVERLAP` 的 `buildPercent`）缺失/类型错误保留原文并标 `INVALID`（`OVERLAP` 单缺 `buildPercent` 且其余几何值有效时标 `MISSING`；缺 ID 或不可定位采样时间时明确拒绝，源队列保留）。次要附属字段（`seat`、`coreSpeed`、`workTableTeam`、`customerNames`、`createTime`、`buildPicPath` 等）缺失或为 `null` 时记入 `raw.data.field_issues` 留痕，**不连坐作废有效的实测值**；缺失位置不补零，存 `position_m: null`（前台显示“未上报”）。存在 `seat` 但没有外部位置段时以捕获会话作为技术段 ID，平台位置资格仍为未验证，不代表连续覆盖或校准通过。
- 异常抓拍图按需拉取（`image-sync.cjs`）：设备接口本身不返回合格/超限结论，采集器在记录 `STORED` 后对照当前任务冻结 `rule_snapshot` 精确比对，**仅对超限（`FAIL`）记录拉取并上传 HTTP 抓拍图**（合格与未判定记录跳过下载，防撑爆中心磁盘）；无法直链下载的目录路径或本地盘符自动跳过，前台回退至实测值比例对照图。
- 模拟诊断数值场景使用20mm虚拟铜带；规格场景用当前规格几何值。coreSpeed/angle/coreDiameter/controlStatus的0仅是模拟占位，未宣称真实测量；不参与判定。没有图片输出时buildPicPath为空，不伪造现场实拍。
- HTTP 200还必须code=200且success=true；count/分页完整性、重复ID、同ID异原文均校验。数据集分页途中改变会失败并保留队列，下次重试整个固定窗口。无法从文档保证供应商排序/迟到窗口，HW须补测；尚未作高吞吐容量验收。
- ODM02：每页交给保存逻辑前，先核对剩余总数和应有页长；超出count或非末页不足limit明确停止，不把异常页交给处理程序。前面已保存的合法页保留，collect失败不开始本次上传。若厂家限制了有效页容量，须配置其确认的limit，不猜测偏移继续读取。
- ODM02：独立Collector上传同时遵守原50条批次和中心1MiB请求体上限，按最终JSON的UTF-8字节数计算（含封套及分隔符）。单条仍超限时以PLATFORM_RECORD_TOO_LARGE停止并保留PENDING原文，需处理来源/契约，不截断图片路径或原文，不跳过该点。此处只修独立Collector，不宣称其他上传链路已完成按字节拆批。
- 原文通过JSON文本保留（数值为供应商JSON数值的解析结果），平台raw内避免小数JSON Number；未做供应商原始HTTP字节归档。HTTP解析前会拒绝将被JSON.parse静默舍入的数字；此类报文留在源端等待更正/无损解析适配，不继续产生可能错误的判定。
- 同设备不同时运行模拟器内置适配和独立采集器读取同一份样本；两种宿主各管理自身捕获会话。源ID稳定性、清库后ID重用等仍需真机确认。

## 迁移与上线
017仅给已有两项设备追加原文格式注册，bootstrap同时覆盖新安装；不改历史原文、任务快照或不圆度。先备份、正常迁移，再更新模拟器镜像；只构建未部署。现存迁移校验漂移必须先人工核对，禁止跳过校验/覆盖旧checksum。
模拟器Dockerfile已包含共用M08目录；部署仍保留现有数据卷。回退旧模拟器后历史新格式仍能查询；新队列的设备源/重试需要ODM01版本，不将新样本反写成旧格式。

## 定时时间窗轮询与自动建盘模式（ODM04 `auto-collector.cjs`）
设备厂家已确认 `POST /sys/copperStrip/getGapRealTimeData` 支持仅传时间段（`startTime`～`endTime`、`lineId` 留空 `""`）拉取新增测量记录，且现场工人在设备端录入框直接扫码或输入订单/盘号（`lineId`）。
- 单次拉取：`node adapters/inspur/http/auto-collector.cjs <配置文件> --once`
- 常驻轮询：`node adapters/inspur/http/auto-collector.cjs <配置文件>`（默认每 `pollIntervalMs=60000` 毫秒滑动时间窗轮询，带 `overlapMs=10000` 毫秒重叠去重与 `15000` 毫秒设备心跳保活）
- 遇到新 `row.lineId` 时，自动调用中心 `POST /api/v1/devices/:deviceId/odm-auto-bind`：优先匹配待开始任务或条码，若不存在则按该设备的自动发现档案（或默认启用规格与配方）自动建工单、建盘、启动检测任务并登记 `m02.odm_order_binding`；切换新 `lineId` 时自动收尾上一盘任务并触发自动报告生成。空 `lineId` 热机试拍记录记入本地 `skipped_unlabeled` 表留痕，不阻塞后续正式生产记录。
- 单条坏数据不卡整台设备（TASKNO03）：某一行本身不合契约时，该行连同原因记入本地 `set_aside_rows` 表（原文最多保留 64 KB，同一行重复出现只累加 `seen_count`），其余行照常入队上传，水位照常前移。属于这一类的有：记录编号为空或超过 128 字（`VENDOR_ID_INVALID`）；任务单号不是文本、超过 128 字或含控制字符（`VENDOR_LINE_INVALID`）；数据类型不符（`VENDOR_TYPE_MISMATCH`）；采样时间无法解析或不在公元 0000–9999 年内（`VENDOR_TIMESTAMP_INVALID` / `VENDOR_DATE_INVALID`）；单行过大、一次上传（1 MiB）装不下（`VENDOR_RECORD_TOO_LARGE`）；行内有 JSON 读不准的数字（有效数字过多或超大整数，`VENDOR_NUMBER_UNSAFE`，按来源原文留存，四舍五入后的值不会入库）；已入队或暂存中的行被来源改了内容（`VENDOR_SOURCE_CONTENT_CONFLICT`，保留先收到的版本）。轮询日志 `ODM04_AUTO_POLLED` 的 `setAside` 为本轮新放一边的条数，`setAsideRows` 列出前 20 条的编号、任务单号和原因。放一边的行不会自动补传，平台页面也看不到，需人工核对 `set_aside_rows` 或日志。整包响应不合法（非 JSON、条数对不上、`data` 各行以外的数字读不准、同一页出现重复的有效编号）、平台或来源不可达、绑定冲突仍按原逻辑整轮重试，不属于此类。暂存在 `skipped_unlabeled`（空任务单号或默认任务单号）和 `clock_wait`（设备时钟超前）里的行被来源改了内容时，暂存的那一版照 SHOP01、DLV01 的要求不被覆盖，改过的那一条按上面的 `VENDOR_SOURCE_CONTENT_CONFLICT` 放一边，本轮继续；只补任务单号或只补图片仍照原逻辑接收。此前这里整轮报错，水位不前移，该设备此后的数据都进不来，要人工删掉暂存行才恢复。
