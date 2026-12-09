# @julyware/clover-server（旧版）

Clover 最初的 TypeScript 本地服务。目前已**冻结**：不再新增功能，并将在一个发布周期后移除。保留在 npm 上仅供已有使用者回退。

[English](README.md)

新用户请改用 [`@julyware/clover-cli`](../server-rust/README.zh.md)。

## 安装

```bash
npm i @julyware/clover-server
```

## 基本用法

```ts
import { createServer, setupServerMiddleware } from '@julyware/clover-server';
```

ACP 类型定义也可从 `@julyware/clover-server/acp` 引入。

## 文档

- [Clover 总览](../../README.zh.md)
