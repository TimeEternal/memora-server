# memora-server

拾忆（Memora）AWS Serverless 测试原型后端独立仓库，配合原生鸿蒙客户端仓库 `memora-harmony` 使用。

## 职责边界
- **身份认证**：华为 `Account Kit` `authorizationCode` 后端换码验签 + 手机验证码登录 + JWT 签发与 Refresh Token 轮换 + 应用内自助注销。
- **图片存储**：私有 Amazon S3 Bucket 预签名直传（PUT）与权限校验读取（GET / CloudFront）。
- **双层组织关系**：
  - 人际组织关系：`spaces` + `space_members`（个人空间 / 共享空间 + 邀请码 + `owner/editor/viewer` 权限）；
  - 内容组织关系：`memories.thread_id` + `memory_links`（`supersedes / supplement / same_topic` 记忆串关联）。
- **AI 策略**：服务器**不代垫任何付费大模型**（首版用户自带 Key 由鸿蒙端侧直连）；仅提供原型可选的 OpenRouter Free Tier（`~z-ai/glm-latest:free`）纯文本结构化抽取接口，仅收端侧 OCR 原文和备注，不传私密原图。

## 快速开始
```bash
npm install
cp .env.example .env   # 填入本地测试变量（.env 已被 .gitignore 忽略，严禁提交密钥）
npm run dev            # 启动本地原型服务 http://localhost:8787
npm run test:ai        # 测试 OpenRouter 免费模型结构化提取
npm run build          # TypeScript 编译检查
```

## 数据库初始化
将 [`sql/001_init.sql`](sql/001_init.sql) 应用到 **Amazon Aurora DSQL** 或 **Amazon Aurora PostgreSQL (Serverless)** 即可创建全部 8 张核心表。

## 契约文档
前后端接口契约见 [`docs/openapi.yaml`](docs/openapi.yaml)。
