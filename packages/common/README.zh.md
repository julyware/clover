# @julyware/common

Clover 各包共用的 TypeScript 工具库。这是 Clover 的内部依赖，大多数用户无需单独安装。

[English](README.md)

## 安装

```bash
npm i @julyware/common
```

## 基本用法

```ts
import { greet, Greeter } from '@julyware/common';

greet('Clover');                     // "Hello, Clover!"
new Greeter(['A', 'B']).sayHello(); // ["Hello, A!", "Hello, B!"]
```

## 文档

- [Clover 总览](../../README.zh.md)
