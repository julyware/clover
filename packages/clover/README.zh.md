# @julyware/clover-ui

可嵌入的 Clover UI 组件，让宿主页面把 Clover 编辑器与对话界面挂载到已有的 DOM 元素中。

[English](README.md)

## 安装

```bash
npm i @julyware/clover-ui
```

## 基本用法

```ts
import { Clover } from '@julyware/clover-ui';

// 把界面挂载到 id 为 "root" 的元素中
Clover('root');
```

`Clover(domId, doc?, fileName?)` 的第一个参数是必须已存在的容器元素 id；可选传入文档及其文件名，以便启动时直接打开内容。样式会自动注入。

## 文档

- [Clover 总览](../../README.zh.md)
