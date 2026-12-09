# @julyware/common

Shared TypeScript utilities used by the Clover packages. This is an internal dependency of Clover; most users do not need to install it directly.

[简体中文](README.zh.md)

## Install

```bash
npm i @julyware/common
```

## Basic usage

```ts
import { greet, Greeter } from '@julyware/common';

greet('Clover');                     // "Hello, Clover!"
new Greeter(['A', 'B']).sayHello(); // ["Hello, A!", "Hello, B!"]
```

## Documentation

- [Clover overview](../../README.md)
