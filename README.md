<p align="center">
  <img src="./docs/icon.png" width="112" height="112" alt="拾忆 Memora 后端服务图标" />
</p>

# 拾忆 Memora — AWS Serverless 后端 (`memora-server`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Build & Release Memora Server](https://github.com/TimeEternal/memora-server/actions/workflows/build.yml/badge.svg)](https://github.com/TimeEternal/memora-server/actions/workflows/build.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-Node.js%2022-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![AWS Serverless](https://img.shields.io/badge/AWS-Lambda%20%2B%20Aurora%20DSQL%20%2B%20S3-FF9900?logo=amazonwebservices&logoColor=white)](https://aws.amazon.com/)
[![Companion Clients](https://img.shields.io/badge/Clients-HarmonyOS%207.0%2B%20%26%20Android%208.0%2B-0A59F7)](https://github.com/TimeEternal/memora-harmony)
[![Unit Tests](https://img.shields.io/badge/Tests-74%20passed%20(24%20suites)-2EA043)](#核心工程架构与测试保障)

**随手一拾，随时可忆。**  
拾忆（Memora）的 TypeScript + AWS Serverless 后端独立仓库，为同仓双原生客户端 [`memora-harmony`](https://github.com/TimeEternal/memora-harmony)（同时支持 **HarmonyOS 7.0+ / API 26** 与 **Android 8.0+ / API 26+**）提供多模态意图理解、零依赖二进制 EXIF/SOFn 图像头与景点地标解析、12 类记忆卡片声明式抽取、双层组织增量同步、混合检索、只读 MCP 接口、私有 S3 媒体代理与身份认证能力。

---

## 为什么做「拾忆」？（产品动机）

现在很多人的手机已经变成了一个巨大的信息垃圾场：微信收藏的文章再没打开过、小红书攻略出发时找不到、停车拍的照片回来翻半天相册、朋友推荐的餐厅忘了名字、保修期和复查时间一晃就过……

> **我们已经有太多保存信息的方式，却缺少一个能在需要时重新找到信息的工具。**  
> **普通笔记软件要求用户主动整理，而拾忆的目标是让用户尽可能不整理；普通相册保存的是图片，而拾忆保存的是图片背后的事情。**

`memora-server` 的核心使命，就是在**零固定服务器闲置成本、不代垫付费大模型账单**的前提下，把用户随手发来的截图、实拍照片、位置、时间和一句话语音，转化为结构化、可关联、可跨设备与家人共享的长期个人生活记忆库：

| 用户保存的内容 | 端云协同做什么 |
| :--- | :--- |
| 一张停车场照片 / 语音 | 绑定真实车位与坐标，回取车时在「此刻」一键直达 |
| 一张快递截图 | 提取取件码，生成临时待办卡片并支持一键复制 |
| 一张演唱会门票 / 预约券 | 拆分有效期、最晚预约日与提醒时间 |
| 一张购物订单 | 记录商品、实付金额与保修期限 |
| 一篇旅游攻略 / 景点照片 | 将 EXIF 门牌号升级解析为真实景点地标并归入目的地 |
| 一句语音「明天去吃海底捞」 | 语义判定为「存记忆」，自动匹配实景菜品图并镜像至私有 S3 |
| 一句语音「上个月杭州烧烤店叫什么？」 | 语义判定为「问记忆」，按相关度排序直接召回原始记忆 |

---

## 系统架构预览

<p align="center">
  <img src="./docs/architecture.jpg" width="100%" alt="Memora 拾忆 AWS Serverless 与多模态 AI 架构图" />
</p>

```mermaid
flowchart TD
  Clients["memora-harmony 双原生客户端 (HarmonyOS 7.0+ / Android 8.0+)"] --> Gateway["API Gateway HTTP API / Node.js 22 HTTP"]
  Agents["个人 AI Agent (JSON-RPC 2.0 只读 MCP)"] --> Gateway
  Gateway --> Router["routeRequest 双模路由 (可插拔 RouteDeps 接缝)"]

  Router --> Auth["AuthService (华为 Account Kit / SMS OTP / JWT 热缓存)"]
  Router --> AiPipe["6 级免费多模态 VL 容灾链路 + 12 类记忆注册表"]
  Router --> GeoMedia["PoiResolverAdapter (~11m 网格缓存) + 实景图 S3 短链代理"]
  Router --> SearchMcp["抗 OCR 空格折叠检索 + Int8VectorIndex 最小堆向量预筛 + 只读 MCP"]
  Router --> SyncStore["MemoraStore (DsqlStore / PrototypeStore 两阶段附件事务同步)"]

  AiPipe --> ExifParser["零依赖 64 KB 前缀二进制 EXIF / SOFn 图像头解析器"]
  GeoMedia --> WarmCache["LruTtlCache (字节权重上限 + Singleflight 并发合并)"]
  Auth --> WarmCache
  SyncStore --> Dsql["Amazon Aurora DSQL (DsqlClientFactory + IAM 令牌缓存与 28P01 自愈)"]
  SyncStore --> PrivateS3["私有 Amazon S3 (SigV4 预签名直传/读取 + 批量清理)"]
  GeoMedia --> PrivateS3
```

---

## 快速上手与配置教程

### 第一步：本地 3 分钟极速启动（无需 AWS 账号即可体验）

当未配置 `DSQL_CLUSTER_ENDPOINT` 时，服务端会自动启用内存存储模式（`PrototypeStore`），方便本地直接跑通全套 API、增量同步与 AI 能力：

```bash
git clone https://github.com/TimeEternal/memora-server.git
cd memora-server
npm install
cp .env.example .env
```

编辑 `.env`（**至少配置 1 个下方免费 AI 平台的 Key 即可启用多模态能力**），然后运行：

```bash
npm run dev         # 启动本地开发服务：http://localhost:8787
npm test            # 运行全部单元测试（24 个测试套件 / 74 项用例，零外部网络依赖）
npm run typecheck   # TypeScript 严格类型检查（tsc --noEmit）
npm run test:ai     # 烟测多模态 / 文本结构化抽取链路
npm run build       # TypeScript 编译检查并输出至 dist/
```

---

### 第二步：配置免费多模态 AI 容灾链路

`memora-server` 内置了 **6 级按能力评分从高到低的 100% 多模态 VL 容灾链路**（见 [`src/services/ai.openrouter.ts`](src/services/ai.openrouter.ts) 与 [`src/services/ai/cascade.ts`](src/services/ai/cascade.ts)）。当高优先级模型触发限流或超时，系统会自动无缝降级到下一级模型：

| 容灾顺位 | 平台 | 模型 | 对应环境变量 | 申请 Key 入口 |
| :---: | :--- | :--- | :--- | :--- |
| **#1** | **魔搭 ModelScope** | `Qwen/Qwen3.8-Flash-Next` | `MODELSCOPE_API_KEY` | [ModelScope API 令牌](https://modelscope.cn/my/myaccesstoken) |
| **#2** | **OpenRouter** | `nvidia/nemotron-3.5-super-vl:free` | `OPENROUTER_API_KEY` | [OpenRouter Keys](https://openrouter.ai/keys) |
| **#3** | **OpenRouter** | `google/gemma-4-31b-it:free` | `OPENROUTER_API_KEY` | 同上 |
| **#4** | **OpenRouter** | `google/gemma-4-26b-a4b-it:free` | `OPENROUTER_API_KEY` | 同上 |
| **#5** | **智谱 BigModel** | `glm-4.1v-thinking-flash`（自动剥离思考标签） | `ZHIPU_API_KEY` | [智谱开放平台](https://open.bigmodel.cn/usercenter/apikeys) |
| **#6** | **智谱 BigModel** | `glm-4v-flash`（永久免费托底） | `ZHIPU_API_KEY` | 同上 |

> **小贴士**：
> - **不需要三家全配**：只填任意 1 个平台的 Key 就能正常工作（推荐至少配 **智谱 `ZHIPU_API_KEY`** 作为永久免费托底，或同时配齐三家实现高可用容灾）；
> - 想要自定义单平台模型名，可在 `.env` 或 Lambda 环境变量中覆盖 `MODELSCOPE_MODEL`、`OPENROUTER_FREE_VISION_MODEL`、`ZHIPU_VISION_MODEL`。

最小可运行 `.env` 示例：
```ini
PORT=8787
NODE_ENV=development
JWT_SECRET=replace-with-random-32-char-secret
SMS_PROTOTYPE_MODE=true

# 至少配置以下任意一个免费多模态 API Key
MODELSCOPE_API_KEY=<your-modelscope-api-key>
OPENROUTER_API_KEY=<your-openrouter-api-key>
ZHIPU_API_KEY=<your-zhipu-api-key>
```

---

### 第三步：部署到 AWS Serverless（生产/个人长期托管）

整套架构基于 **API Gateway + Lambda + Aurora DSQL + 私有 S3**，日常个人/小团队测试基本处于 AWS 免费层或极低按量费用：

1. **创建私有 Amazon S3 Bucket**：
   - 保持 **Block all public access（阻止所有公开访问）** 开启，启用服务端加密 `SSE-S3 (AES256)`，记下 Bucket 名称填入 `AWS_S3_BUCKET`。
2. **创建 Amazon Aurora DSQL 集群并初始化表结构**：
   - 创建集群后获取端点 `<cluster-id>.dsql.<region>.on.aws`，填入 `DSQL_CLUSTER_ENDPOINT`；
   - 执行 [`sql/001_init.sql`](sql/001_init.sql) 或运行迁移脚本 `npx tsx src/scripts/migrate-dsql.ts` 创建全部核心表与异步二级索引。
3. **部署 AWS Lambda（Node.js 22）与 HTTP API Gateway**：
   - 从本仓库 **[Releases](https://github.com/TimeEternal/memora-server/releases)** 下载最新 `Memora-Server-lambda-bundle.zip`（或本地 `npm run build` 后打包 `dist/`、`node_modules/`、`package.json`）；
   - 创建 `nodejs22.x` Lambda 函数（推荐 512MB 内存、30s 超时，Handler 为 `dist/index.handler`），为执行角色授予上述 S3 读写权限与 Aurora DSQL 连接权限；
   - 绑定一个 **Amazon API Gateway (HTTP API)** 并将 `$default` 路由指向该 Lambda，将生成的网关域名填入 Lambda 环境变量 **`PUBLIC_API_BASE_URL`**（用于生成 `/v1/media/cover` 短链）；
   - 按下方 Secrets 清单补齐 `JWT_SECRET` 与 AI 平台 Key。
4. **对接跨端客户端（HarmonyOS 7.0+ & Android 8.0+）**：
   - 将你的 API Gateway 地址填入 [`memora-harmony`](https://github.com/TimeEternal/memora-harmony)（鸿蒙端 `.env.local` 或 Android 端 `MEMORA_SERVER_BASE_URL` 构建配置 / GitHub Secret `MEMORA_SERVER_BASE_URL`）后编译安装即可连通。

---

### 第四步：核心接口快速烟测

将 `<API_BASE>` 替换为你的 `http://localhost:8787` 或 AWS API Gateway 地址：

```bash
# 1. 健康检查
curl "<API_BASE>/health"

# 2. 语音语义意图分流（SAVE 存记忆 vs ASK 问记忆）
curl -X POST "<API_BASE>/v1/ai/route-intent" \
  -H "Content-Type: application/json" \
  -d '{"utterance":"明天晚上去吃海底捞火锅","memories":[]}'

# 3. 照片 EXIF 坐标转景点地标
curl -X POST "<API_BASE>/v1/geo/resolve-poi" \
  -H "Content-Type: application/json" \
  -d '{"latitude":30.2314,"longitude":120.1489,"rawAddress":"西湖区南山路15号"}'
```

完整 OpenAPI 3.1 接口契约请查看 [`docs/openapi.yaml`](docs/openapi.yaml)。

---

## 核心能力与职责边界

1. **多模态 AI 接口与 12 类记忆卡片体系**：
   - 统一覆盖 `coupon`（优惠券）、`dining`（探店美食）、`parking`（停车车位）、`pickup`（快递取件）、`travel`（旅游攻略）、`medical`（就医复查）、`ticket`（演出门票）、`recipe`（下厨菜谱）、`reference`（装修买前参考）、`notice`（通知待办）、`order`（购物售后）、`other`（随手记事）共 **12 类记忆卡片**；
   - `POST /v1/ai/route-intent`：语音语义存/问分流（兼容 `voiceText` 与 `utterance`）与防幻觉记忆 ID 白名单召回排序；
   - `POST /v1/ai/enrich-motivation`：动机抽取、近期记忆关联与 Bing Photo-Only / Wikimedia 实景图并行匹配（二进制魔数与尺寸过滤品牌 Logo/窄图并镜像至私有 S3）；
   - `POST /v1/ai/analyze-photo`：融合照片像素 + 零依赖 64 KB 有界前缀 EXIF（拍摄时间 + GPS 自动转景点地标）+ 端侧 OCR + 语音口述的多模态深度理解；
   - `POST /v1/ai/free-extract`（需 Bearer JWT）：仅基于端侧 OCR 文本与用户备注的结构化候选字段抽取（不上传原图）。
2. **地理与媒体代理**：
   - `POST /v1/geo/resolve-poi`：基于中文维基地理检索 + Nominatim 反向地理编码并发兜底，将原始门牌号升级为真实景点/地标名称，并在热实例内按 ~11m 坐标网格缓存；
   - `GET /v1/media/cover?key=...`：私有 S3 封面图短链接二进制代理（路径正则白名单防穿越 + `LruTtlCache` 字节预算缓存 + `Cache-Control` / `nosniff` 响应头）。
3. **认证、两阶段附件注册与双层组织增量同步**：
   - 华为 `Account Kit` `authorizationCode` 验签换码 + 手机验证码登录 + Refresh Token 轮换吊销 + 自助销户（`DELETE /v1/account` 批量清理元数据与私有 S3 对象）；
   - 人际空间（`spaces` / `space_members`）与内容记忆串（`memories.thread_id` / `memory_links`）双层组织；
   - 两阶段附件同步（`POST /v1/assets/presign-upload` 直传 S3 后调用 `POST /v1/assets` 注册附件元数据与图像 `width` / `height`），事务内同步递增父记忆 `sync_version`，配合 `GET /v1/sync` 游标实现按需增量拉取；
   - 设备推送令牌注册（`POST /v1/devices/push-token`）与基于地理围栏 + 临期提醒的情境召回（`POST /v1/recommendations/context`）。

---

## 核心工程架构与测试保障

- **声明式 12 类记忆卡片注册表**（[`src/domain/memory-categories.ts`](src/domain/memory-categories.ts)）：以 `MEMORY_CATEGORY_SPECS` 单一数据源集中定义 12 类卡片的标准 ID（`MemoryCategory`）、中英文搜索前缀别名、关键词快速推断优先级、默认动机标签与实景搜图后缀，并通过 `MEMORY_CATEGORY_PROMPT_UNION` 自动插值到全部 AI 提示词（[`src/services/ai/prompts.ts`](src/services/ai/prompts.ts)），新增卡片类型无需跨模块散弹修改。
- **零依赖二进制 EXIF / SOFn 图像头解析器**（[`src/utils/image-metadata.ts`](src/utils/image-metadata.ts)）：`inspectBase64ImageHeader` 与 `parseImageMetadata` 仅解码前 64 KB Base64 前缀即可识别 PNG（`IHDR`）、WebP（`VP8 ` / `VP8L` / `VP8X`）、HEIC/AVIF（`ftyp`）与 JPEG（`APP1` TIFF EXIF 相机型号、拍摄时间戳、GPS 度分秒有理数坐标及 `SOFn` 帧尺寸），并在缩略图场景下以真实 `SOFn` 帧宽高覆盖陈旧的 EXIF `0xA002` / `0xA003` 尺寸标签。
- **热实例字节预算 `LruTtlCache` 与 Singleflight 并发合并**（[`src/utils/lru-cache.ts`](src/utils/lru-cache.ts)）：提供 `O(1)` 读写、条目数与字节权重双上限（`maxEntries` / `maxWeight`）、无后台定时器的惰性 TTL 淘汰（兼容 AWS Lambda 实例冻结/解冻）以及 `getOrLoad()` 并发未命中合并，统一支撑 POI ~11m 坐标网格缓存、S3 实景封面二进制缓存（`readWebCoverFromS3`）、Aurora DSQL IAM 鉴权令牌缓存与 Access JWT 验签缓存。
- **`Int8VectorIndex` 二阶段最小堆向量检索**（[`src/services/search/vector-cache.ts`](src/services/search/vector-cache.ts)）：第一阶段结合空间、分类与生命周期过滤，在内存占用缩小 4 倍的对称 `Int8Array` 量化镜像上通过有界 Top-K 二叉最小堆（`O(N + K log K)` 动态阈值抬升）快速初筛；第二阶段使用精确 `Float32Array` 余弦相似度重排与峰值相对截断，并提供 `blendVectors` 图文混合向量加权。
- **两阶段附件事务 `sync_version` 递增与 DSQL 自愈**（[`src/store/dsql.store.ts`](src/store/dsql.store.ts)、[`src/store/dsql.mappers.ts`](src/store/dsql.mappers.ts)）：`DsqlStore.registerAsset` 与 `PrototypeStore.registerAsset` 在写入附件时事务性递增父记忆 `sync_version`，确保 `POST /v1/memories` → S3 直传 → `POST /v1/assets` 两步上传能被增量 `GET /v1/sync` 精准捕获，且在无记忆变更时完全跳过 `assets` 表扫描；同时通过纯函数行映射保留附件 `width` / `height`，并在遇到 PostgreSQL `28P01` / `28000` 令牌过期时自动旁路刷新 IAM 令牌单次重连（重连失败时安全关闭双端连接）。
- **可插拔适配器接缝与确定性单测闭环**（`24` 个测试套件 / `74` 项单元测试）：路由层通过 `RouteDeps`（[`src/routes/types.ts`](src/routes/types.ts)）解耦存储、S3 媒体、AI、认证与 POI 解析器（`PoiResolverAdapter` / `LandmarkProvider` / `ReverseGeocodeProvider`，见 [`src/services/poi.service.ts`](src/services/poi.service.ts)），持久层通过 `DsqlClientFactory`（[`src/store/dsql.store.ts`](src/store/dsql.store.ts)）解耦底层数据库连接。全仓 [`tests/`](tests) 下共 **24 个测试套件、74 项单元测试**，无需真实 AWS 资源或外网请求即可在 ~2 秒内完成全量回归验证。

---

## 混合检索与只读 MCP 接口

除了常规同步与 AI 接口外，`memora-server` 还提供面向记忆召回与个人 AI Agent 集成的只读能力：

- **`GET /v1/memories/search?q=<query>&spaceId=<id>&includeArchived=<bool>&limit=<n>`**（需 Bearer JWT）：
  - **抗 OCR 空格折叠**：自动忽略相邻汉字之间被 OCR 误插入的空白，并返回可 1:1 映射回原文坐标的高亮区间 `highlights` 与居中摘要 `excerpt`；
  - **行内与自然语言筛选**：支持全部 12 类记忆中英文前缀别名（如 `券:`、`探店:`、`停车:`、`取件:`、`攻略:`、`复查:`、`门票:`、`菜谱:`、`参考:`、`通知:`、`订单:` 等）、`in:<空间名>`、`today`/`yesterday`/`7d`/`30d`/`上周`/`上个月`/`去年`、`archived:` 以及冲突条件短路检测；
  - **拼音与分层排序**：内置轻量独立实现的拼音全拼 / 首字母 / 前缀 / 多音字匹配，按「标题与备注 > 位置与标签凭证 > OCR 正文 > 拼音」分层排序，已归档记忆自动沉底降权，同层内结合 Frecency 时间衰减频次排序；
  - **向量预筛组件**：提供 `Int8VectorIndex`（[`src/services/search/vector-cache.ts`](src/services/search/vector-cache.ts)）支持 `int8` 量化最小堆预筛 + `float32` 精确 cosine 复算与图文混合向量加权。
- **`POST /v1/mcp`**（需 Bearer JWT，JSON-RPC 2.0，严格只读）：
  - 基于声明式只读工具表 `MCP_READ_ONLY_TOOLS`（[`src/routes/mcp.routes.ts`](src/routes/mcp.routes.ts)）暴露 4 个只读工具：`search_memories`、`get_memory_detail`、`list_upcoming_deadlines`、`list_spaces`；
  - 严格按 `space_members` 鉴权隔离，排除已删除与 `local_only` 私密记录，支持 `2024-11-05` / `2025-03-26` / `2025-06-18` 协议版本协商。

---

## 目录结构

```text
├── docs/
│   ├── architecture.jpg         # AWS Serverless 与多模态 AI 系统架构图
│   ├── icon.png                 # 服务图标
│   └── openapi.yaml             # OpenAPI 3.1 完整接口与领域模型契约
├── sql/
│   └── 001_init.sql             # Amazon Aurora DSQL 核心表与 ASYNC 索引定义
├── src/
│   ├── config/
│   │   ├── constants.ts         # HTTP 头、分页上限、S3/DSQL 超时与地理围栏命名常量
│   │   └── env.ts               # 环境变量集中加载（无硬编码密钥与线上域名）
│   ├── domain/
│   │   └── memory-categories.ts # 12 类记忆卡片声明式策略注册表（别名、分类推断、实景后缀）
│   ├── index.ts                 # Node.js HTTP / AWS Lambda 双模入口路由（routeRequest / handler）
│   ├── routes/
│   │   ├── ai-geo.routes.ts     # 多模态看图、意图分流、动机增强、景点 POI 与封面短链代理
│   │   ├── auth.routes.ts       # 华为 Account Kit 登录、SMS OTP 与 JWT 刷新轮换
│   │   ├── mcp.routes.ts        # JSON-RPC 2.0 声明式只读远程 MCP 服务端
│   │   ├── types.ts             # RouteDeps 及存储/AI/POI/认证可插拔适配器契约
│   │   └── workspace.routes.ts  # 空间协作、S3 预签名、记忆与附件注册、混合检索及增量同步
│   ├── services/
│   │   ├── ai/                  # 6 级多模态 VL 容灾声明式策略、提示词模板与防幻觉解析
│   │   ├── ai.openrouter.ts     # 意图路由、动机增强、EXIF 自动注入与多模态看图编排
│   │   ├── auth.service.ts      # 华为 OAuth / SMS OTP / JWT 认证与热实例验签缓存
│   │   ├── aws-clients.ts       # S3 单例与 Aurora DSQL IAM 令牌并发合并缓存
│   │   ├── poi.service.ts       # EXIF 坐标转景点/地标解析（可插拔数据源 + ~11m 网格 LRU 缓存）
│   │   ├── s3.service.ts        # 私有 S3 预签名上传/读取与 1000 键分批并发清理
│   │   ├── search/              # 抗 OCR 空格折叠检索、拼音匹配与 Int8VectorIndex 最小堆预筛
│   │   ├── temporal-resolver.ts # 相对时间词转绝对 ISO-8601 时间戳解析器
│   │   └── web-image.service.ts # 实景配图检索、二进制魔数/尺寸校验、S3 镜像与短链缓存代理
│   ├── store/
│   │   ├── dsql.mappers.ts      # Aurora DSQL 行记录到领域模型的纯函数映射器（含宽高映射）
│   │   ├── dsql.store.ts        # Aurora DSQL 持久化实现（DsqlClientFactory、两阶段同步与 28P01 自愈）
│   │   ├── memory.store.ts      # 本地内存回退存储 PrototypeStore（无数据库时用于本地开发与测试）
│   │   ├── store.interface.ts   # MemoraStore 统一存储抽象接口
│   │   └── store.utils.ts       # 单调递增版本号、Haversine 距离与情境推荐排序纯函数
│   ├── types/
│   │   └── domain.ts            # 核心领域实体与联合类型定义
│   ├── utils/
│   │   ├── errors.ts            # 表驱动 HTTP 错误码映射与未知异常脱敏
│   │   ├── http.ts              # 带 AbortController 超时控制的 HTTP 工具
│   │   ├── image-metadata.ts    # 零依赖 64 KB 有界前缀图像魔数、SOFn 尺寸与 EXIF 解析器
│   │   ├── lru-cache.ts         # 带字节权重预算与 Singleflight 并发合并的 O(1) LruTtlCache
│   │   └── validation.ts        # 输入校验、坐标边界守卫与防路径穿越检查
│   └── scripts/
│       ├── migrate-dsql.ts      # Aurora DSQL 表与异步索引迁移脚本
│       └── test-openrouter.ts   # AI 提取接口本地烟测脚本
└── tests/                       # 12 个测试文件（24 个测试套件 / 74 项单元测试）
```

---

## CI/CD 与 GitHub Secrets 配置

仓库已配置 **GitHub Actions + git-cliff**（见 [`.github/workflows/build.yml`](.github/workflows/build.yml)）：
- 每次 PR / 推送均自动执行 `npm ci` + `npm run build`（及 `npm test` 本地可复现校验）并打包 `Memora-Server-lambda-bundle.zip`；
- 推送 `main` 更新滚动 `latest` Release，推送 `v*` 标签自动生成 `git-cliff` 中文更新日志并发布正式 Release；
- 若配置了 AWS OIDC 角色（`AWS_ROLE_TO_ASSUME`）或 IAM 凭证，推送 `main` 时会自动部署 Lambda 代码并同步全部运行时环境变量。

Fork 后在 **Settings → Secrets and variables → Actions** 中配置以下 Secrets：

| Secret 名称 | 分类 | 说明 |
| :--- | :--- | :--- |
| `PUBLIC_API_BASE_URL` | 运行时 | 对外 API Gateway 基础地址（用于生成 `/v1/media/cover` 短链） |
| `AWS_REGION` | 部署 & 运行时 | AWS 部署区域 |
| `AWS_LAMBDA_FUNCTION_NAME` | 部署 | 目标 Lambda 函数名称 |
| `AWS_S3_BUCKET` | 运行时 | 私有媒体 S3 Bucket 名称 |
| `DSQL_CLUSTER_ENDPOINT` | 运行时 | Amazon Aurora DSQL 集群端点 |
| `JWT_SECRET` | 运行时 | 生产环境 JWT 签名密钥（建议 32+ 位高熵随机串） |
| `MODELSCOPE_API_KEY` | AI 容灾链路 | ModelScope 多模态模型密钥 |
| `OPENROUTER_API_KEY` | AI 容灾链路 | OpenRouter 免费多模态模型密钥 |
| `ZHIPU_API_KEY` | AI 容灾链路 | 智谱 GLM 免费多模态模型密钥 |
| `HUAWEI_CLIENT_ID` | 可选（华为登录） | 华为 AGC OAuth Client ID |
| `HUAWEI_CLIENT_SECRET` | 可选（华为登录） | 华为 AGC OAuth Client Secret |
| `AWS_ROLE_TO_ASSUME` | 可选（自动部署） | GitHub OIDC 扮演的 AWS IAM Role ARN（推荐，免长期 AK/SK） |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | 可选（自动部署） | 若未使用 OIDC，可配置具备 Lambda 更新权限的 IAM 凭证 |

---

## 设计致谢

本仓库保持 **MIT License** 开源，所有检索、向量预筛与 MCP 代码均为 100% 独立编写的 TypeScript 实现。其中「抗 OCR 空格文本折叠与偏移映射、行内筛选语法、拼音分层召回、Frecency 排序、`int8` 量化预筛以及只读 MCP 工具形态」等架构设计灵感参考了 [Ciao1019/kestray](https://github.com/Ciao1019/kestray)，特此致谢。
