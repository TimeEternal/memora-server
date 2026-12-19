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
拾忆（Memora）的 TypeScript + AWS Serverless 后端独立仓库，为原生鸿蒙客户端 [`memora-harmony`](https://github.com/TimeEternal/memora-harmony) 提供多模态意图理解、EXIF 景点地标解析、双层组织同步、私有 S3 媒体代理与身份认证能力。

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

## 核心能力与职责边界

### 1. 统一多模态 AI 能力（6 级评分容灾链路）
服务器首版**不代垫付费大模型**（付费模型由鸿蒙端侧 BYOK 直连），仅通过免费额度多模态视觉模型（VL）按能力评分从高到低自动容灾，提供三大核心接口：
- **`POST /v1/ai/route-intent`**：语音语义意图精准分流（**SAVE 存记忆** vs **ASK 问记忆**）与防幻觉记忆召回排序。
- **`POST /v1/ai/enrich-motivation`**：动机抽取、自动关联近期记忆，以及无图时的实景图匹配（Bing Photo-Only 过滤品牌 Logo + 镜像至私有 S3）。
- **`POST /v1/ai/analyze-photo`**：融合压缩照片像素 + EXIF 景点地标 + 拍摄时间 + 端侧 OCR + 语音口述的多模态深度理解。

### 2. 地理与媒体代理服务
- **`POST /v1/geo/resolve-poi`**：将照片 EXIF 原始门牌地址（如 `xx区xx弄xx号`）升级解析为真实景点/地标名称（基于中文维基地理检索 + Nominatim 兜底，过滤学校/弄堂/电话区号/历史事件干扰）。
- **`GET /v1/media/cover?key=...`**：私有 S3 封面图短链接二进制代理（路径正则白名单防穿越 + `Cache-Control` 缓存），解决直连海外 S3 预签名长链接不稳定问题。

### 3. 认证、双层组织与同步
- **身份认证**：华为 `Account Kit` `authorizationCode` 后端验签换码 + 手机验证码登录 + JWT 签发与 Refresh Token 轮换 + 自助注销。
- **双层组织关系**：
  - 人际空间：`spaces` + `space_members`（个人/共享空间、邀请码、`owner / editor / viewer` 权限）；
  - 记忆关联：`memories.thread_id` + `memory_links`（`supersedes / supplement / same_topic`）。
- **私有媒体存储**：Amazon S3（开启 Block Public Access 与 SSE-S3 `AES256` 加密）+ 预签名直传。

---

## 技术栈与目录结构

- **运行环境**：Node.js 22 + TypeScript + AWS Lambda + Amazon API Gateway (HTTP API)
- **数据存储**：Amazon Aurora DSQL（或 PostgreSQL Serverless）+ Amazon S3
- **接口契约**：[`docs/openapi.yaml`](docs/openapi.yaml)
- **数据库 Schema**：[`sql/001_init.sql`](sql/001_init.sql)

```text
src/
├── config/env.ts                # 环境变量集中加载（无硬编码密钥与线上域名）
├── index.ts                     # HTTP / AWS Lambda 双模入口路由
├── services/
│   ├── ai.openrouter.ts         # 6 级多模态 VL 容灾链路、意图路由、动机增强与看图
│   ├── auth.service.ts          # 华为 OAuth / SMS OTP / JWT 认证服务
│   ├── poi.service.ts           # EXIF 坐标转景点/地标解析服务
│   ├── s3.service.ts            # 私有 S3 预签名上传/读取服务
│   └── web-image.service.ts     # 实景配图检索、S3 镜像与短链代理读取
├── store/
│   ├── dsql.store.ts            # Amazon Aurora DSQL 持久化实现
│   └── memory.store.ts          # 本地内存回退存储（无数据库时用于本地开发）
└── scripts/
    ├── migrate-dsql.ts          # Aurora DSQL 表与异步索引迁移脚本
    └── test-openrouter.ts       # AI 提取接口本地烟测脚本
```

---

## 本地开发

### 1. 配置环境变量（严禁提交 `.env`）
```bash
npm install
cp .env.example .env
```
按需在 `.env` 中填入本地调试密钥与地址（完整变量说明见 [`.env.example`](.env.example)）。

### 2. 启动与检查
```bash
npm run dev       # 启动本地开发服务 http://localhost:8787
npm run build     # TypeScript 编译校验
npm run test:ai   # 验证 AI 结构化抽取链路
```

### 3. 数据库初始化
将 [`sql/001_init.sql`](sql/001_init.sql) 或运行 `src/scripts/migrate-dsql.ts` 应用到 **Amazon Aurora DSQL** / **PostgreSQL**。

---

## CI/CD 与 GitHub Secrets 配置

仓库已配置 **GitHub Actions + git-cliff**（见 [`.github/workflows/build.yml`](.github/workflows/build.yml)）：
- 每次 PR / 推送均自动执行 `npm ci` + `npm run build` 校验并打包生产 Lambda 包 `Memora-Server-lambda-bundle.zip`；
- 推送 `main` 更新滚动 `latest` Release，推送 `v*` 标签生成 `git-cliff` 中文更新日志并发布正式 Release；
- 若配置了 AWS OIDC 角色（`AWS_ROLE_TO_ASSUME`）或 IAM 凭证，推送 `main` 时会自动部署 Lambda 代码并同步全部运行时环境变量。

请在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中配置以下 Secrets：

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
