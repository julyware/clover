# @julyware/clover-server (legacy)

The original TypeScript local server for Clover. It is **frozen**: it receives no new features and will be removed after one release cycle. It remains on npm only so existing consumers can roll back.

[简体中文](README.zh.md)

New users should use [`@julyware/clover-cli`](../server-rust/README.md) instead.

## Install

```bash
npm i @julyware/clover-server
```

## Basic usage

```ts
import { createServer, setupServerMiddleware } from '@julyware/clover-server';
```

ACP type definitions are also available from `@julyware/clover-server/acp`.

## Documentation

- [Clover overview](../../README.md)
