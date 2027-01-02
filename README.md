<p align="center">
  <img src="./docs/icon.png" width="112" height="112" alt="拾忆 Memora 后端服务图标" />
</p>

# 拾忆 Memora — AWS Serverless 后端 (`memora-server`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Build & Release Memora Server](https://github.com/TimeEternal/memora-server/actions/workflows/build.yml/badge.svg)](https://github.com/TimeEternal/memora-server/actions/workflows/build.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-Node.js%2022-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![AWS Serverless](https://img.shields.io/badge/AWS-Lambda%20%2B%20Aurora%20DSQL%20%2B%20S3-FF9900?logo=amazonwebservices&logoColor=white)](https://aws.amazon.com/)
[![Companion Client](https://img.shields.io/badge/Client-memora--harmony-0A59F7?logo=harmonyos&logoColor=white)](https://github.com/TimeEternal/memora-harmony)

**随手一拾，随时可忆。**  
拾忆（Memora）的 TypeScript + AWS Serverless 后端独立仓库，为原生鸿蒙客户端 [`memora-harmony`](https://github.com/TimeEternal/memora-harmony)（仅支持 **HarmonyOS 7.0+ / API 26**）提供多模态意图理解、EXIF 景点地标解析、双层组织同步、私有 S3 媒体代理与身份认证能力。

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

---

## 快速上手与配置教程

### 第一步：本地 3 分钟极速启动（无需 AWS 账号即可体验）

当未配置 `DSQL_CLUSTER_ENDPOINT` 时，服务端会自动启用内存存储模式，方便本地直接跑通全套 API 与 AI 能力：

```bash
git clone https://github.com/TimeEternal/memora-server.git
cd memora-server
npm install
cp .env.example .env
```

编辑 `.env`（**至少配置 1 个下方免费 AI 平台的 Key 即可启用多模态能力**），然后启动：

```bash
npm run dev       # 启动本地开发服务：http://localhost:8787
npm run test:ai   # 烟测多模态 / 文本结构化抽取链路
npm run build     # TypeScript 编译检查
```

---

### 第二步：配置免费多模态 AI 容灾链路

`memora-server` 内置了 **6 级按能力评分从高到低的 100% 多模态 VL 容灾链路**（见 [`src/services/ai.openrouter.ts`](src/services/ai.openrouter.ts)）。当高优先级模型触发限流或超时，系统会自动无缝降级到下一级模型：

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
   - 执行 [`sql/001_init.sql`](sql/001_init.sql) 或运行迁移脚本 `npx tsx src/scripts/migrate-dsql.ts` 创建全部核心表与索引。
3. **部署 AWS Lambda（Node.js 22）与 HTTP API Gateway**：
   - 从本仓库 **[Releases](https://github.com/TimeEternal/memora-server/releases)** 下载最新 `Memora-Server-lambda-bundle.zip`（或本地 `npm run build` 后打包 `dist/`、`node_modules/`、`package.json`）；
   - 创建 `nodejs22.x` Lambda 函数（推荐 512MB 内存、30s 超时，Handler 为 `dist/index.handler`），为执行角色授予上述 S3 读写权限与 Aurora DSQL 连接权限；
   - 绑定一个 **Amazon API Gateway (HTTP API)** 并将 `$default` 路由指向该 Lambda，将生成的网关域名填入 Lambda 环境变量 **`PUBLIC_API_BASE_URL`**（用于生成 `/v1/media/cover` 短链）；
   - 按下方 Secrets 清单补齐 `JWT_SECRET` 与 AI 平台 Key。
4. **对接鸿蒙客户端**：
   - 将你的 API Gateway 地址填入 [`memora-harmony`](https://github.com/TimeEternal/memora-harmony) 的 `.env.local`（或 GitHub Secret `MEMORA_SERVER_BASE_URL`）后编译安装即可连通。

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

完整接口定义请查看 [`docs/openapi.yaml`](docs/openapi.yaml)。

---

## 核心能力与职责边界

1. **多模态 AI 接口**：
   - `POST /v1/ai/route-intent`：语音语义存/问分流与防幻觉记忆召回排序；
   - `POST /v1/ai/enrich-motivation`：动机抽取、近期记忆关联与 Bing Photo-Only 实景图匹配（自动过滤品牌 Logo 并镜像至私有 S3）；
   - `POST /v1/ai/analyze-photo`：融合照片压缩像素 + EXIF 地标 + EXIF 拍摄时间 + 端侧 OCR + 语音口述的多模态深度理解。
2. **地理与媒体代理**：
   - `POST /v1/geo/resolve-poi`：基于中文维基地理检索 + Nominatim 兜底，将原始门牌号升级为真实景点/地标名称；
   - `GET /v1/media/cover?key=...`：私有 S3 封面图短链接二进制代理（路径正则白名单防穿越 + `Cache-Control` 缓存）。
3. **认证与双层组织同步**：
   - 华为 `Account Kit` `authorizationCode` 验签换码 + 手机验证码登录 + JWT 轮换；
   - 人际空间（`spaces` / `space_members`）与内容记忆串（`memories.thread_id` / `memory_links`）增量同步。

---

## 目录结构

```text
src/
├── config/
│   ├── constants.ts             # HTTP 头、分页上限、S3/DSQL 超时与地理围栏命名常量
│   └── env.ts                   # 环境变量集中加载（无硬编码密钥与线上域名）
├── domain/
│   └── memory-categories.ts     # 12 类记忆卡片声明式策略注册表（别名、分类推断、实景后缀）
├── index.ts                     # HTTP / AWS Lambda 双模入口路由
├── routes/                      # 模块化路由与可插拔依赖适配器（Auth / Workspace / AI-Geo / MCP）
├── services/
│   ├── ai/                      # 6 级多模态 VL 容灾声明式策略、响应解析与防幻觉校验
│   ├── ai.openrouter.ts         # 意图路由、动机增强、EXIF 自动补全与多模态看图编排
│   ├── auth.service.ts          # 华为 OAuth / SMS OTP / JWT 认证与热实例验签缓存
│   ├── aws-clients.ts           # S3 单例与 Aurora DSQL IAM 令牌 TTL 缓存
│   ├── poi.service.ts           # EXIF 坐标转景点/地标解析服务（可插拔数据源 + 网格 LRU 缓存）
│   ├── s3.service.ts            # 私有 S3 预签名上传/读取与并发批量清理服务
│   ├── search/                  # 抗 OCR 空格折叠检索、拼音匹配与 Int8 量化最小堆向量预筛
│   ├── temporal-resolver.ts     # 相对时间词转绝对 ISO-8601 时间戳解析器
│   └── web-image.service.ts     # 实景配图检索、二进制魔数/尺寸校验、S3 镜像与短链缓存代理
├── store/
│   ├── dsql.mappers.ts          # Aurora DSQL 行记录到领域模型的纯函数映射器
│   ├── dsql.store.ts            # Amazon Aurora DSQL 持久化实现（批量删除与按需增量同步）
│   └── memory.store.ts          # 本地内存回退存储（无数据库时用于本地开发）
├── utils/
│   ├── errors.ts                # 表驱动 HTTP 错误码映射与异常脱敏
│   ├── http.ts                  # 带 AbortController 超时控制的 HTTP 工具
│   ├── image-metadata.ts        # 零依赖有界前缀图像魔数、尺寸与 JPEG/TIFF EXIF 解析器
│   ├── lru-cache.ts             # 带字节预算与 Singleflight 并发合并的 O(1) LRU+TTL 缓存
│   └── validation.ts            # 输入校验与防路径穿越守卫
└── scripts/
    ├── migrate-dsql.ts          # Aurora DSQL 表与异步索引迁移脚本
    └── test-openrouter.ts       # AI 提取接口本地烟测脚本
```

---

## CI/CD 与 GitHub Secrets 配置

仓库已配置 **GitHub Actions + git-cliff**（见 [`.github/workflows/build.yml`](.github/workflows/build.yml)）：
- 每次 PR / 推送均自动执行 `npm ci` + `npm run build` 校验并打包 `Memora-Server-lambda-bundle.zip`；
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

## 混合检索与只读 MCP 接口

除了常规同步与 AI 接口外，`memora-server` 还提供面向记忆召回与个人 AI Agent 集成的只读能力：

- **`GET /v1/memories/search?q=<query>&spaceId=<id>&includeArchived=<bool>&limit=<n>`**（需 Bearer JWT）：
  - **抗 OCR 空格折叠**：自动忽略相邻汉字之间被 OCR 误插入的空白，并返回可 1:1 映射回原文坐标的高亮区间 `highlights` 与居中摘要 `excerpt`；
  - **行内与自然语言筛选**：支持 `券:`/`探店:`/`停车:`/`取件:`/`通知:`/`订单:`、`in:<空间名>`、`today`/`yesterday`/`7d`/`30d`/`上周`/`上个月`/`去年`、`archived:` 以及冲突条件短路检测；
  - **拼音与分层排序**：内置轻量独立实现的拼音全拼 / 首字母 / 前缀 / 多音字匹配，按「标题与备注 > 位置与标签凭证 > OCR 正文 > 拼音」分层排序，已归档记忆自动沉底降权，同层内结合 Frecency 时间衰减频次排序；
  - **向量预筛组件**：提供 `Int8VectorIndex`（`src/services/search/vector-cache.ts`）支持 `int8` 量化内存预筛 + `float32` 精确 cosine 复算与图文混合向量加权。
- **`POST /v1/mcp`**（需 Bearer JWT，JSON-RPC 2.0，严格只读）：
  - 暴露 4 个只读工具：`search_memories`、`get_memory_detail`、`list_upcoming_deadlines`、`list_spaces`；
  - 严格按 `space_members` 鉴权隔离，排除已删除与 `local_only` 私密记录，支持 `2024-11-05` / `2025-03-26` / `2025-06-18` 协议版本协商。

---

## 设计致谢

本仓库保持 **MIT License** 开源，所有检索、向量预筛与 MCP 代码均为 100% 独立编写的 TypeScript 实现。其中「抗 OCR 空格文本折叠与偏移映射、行内筛选语法、拼音分层召回、Frecency 排序、`int8` 量化预筛以及只读 MCP 工具形态」等架构设计灵感参考了 [Ciao1019/kestray](https://github.com/Ciao1019/kestray)，特此致谢。
