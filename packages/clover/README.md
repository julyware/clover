# @julyware/clover-ui

The embeddable Clover UI component. It lets a host page mount the Clover editor and chat interface inside an existing DOM element.

[简体中文](README.zh.md)

## Install

```bash
npm i @julyware/clover-ui
```

## Basic usage

```ts
import { Clover } from '@julyware/clover-ui';

// Mount the UI into an element with id "root"
Clover('root');
```

`Clover(domId, doc?, fileName?)` takes the id of a container element that must already exist. Pass a document and its file name as optional arguments to open content on startup. Styles are injected automatically.

## Documentation

- [Clover overview](../../README.md)
