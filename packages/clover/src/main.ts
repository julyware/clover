import { enableProdMode } from "@angular/core";
import { environment } from "./environments/environment";
import { file, write, dir } from 'opfs-tools';
import { startAngularApp } from "./main.common";
import { DocModel } from "./app/shared/model";


if (environment.production) {
  enableProdMode();
}


const OPENED_LIST_PREFIX = 'openedList_';

const initData = async () => {
  let dataAny: DocModel = {};
  const readDataListText = await file('/dir/file.txt').text();
  if (readDataListText) {
    dataAny.dataList = JSON.parse(readDataListText);
  }

  // 每个项目一个 openedList 文件，按前缀枚举并还原为 { contentRootPath, openedDataList }
  const openedEntries: Array<{ contentRootPath: string; openedDataList: any[] }> = [];
  try {
    const children = await dir('/dir').children();
    for (const child of children) {
      if (child.kind !== 'file' || !child.name.startsWith(OPENED_LIST_PREFIX)) continue;
      const encoded = child.name.slice(OPENED_LIST_PREFIX.length);
      let contentRootPath: string;
      try {
        contentRootPath = decodeURIComponent(encoded);
      } catch {
        continue;
      }
      const text = await file(`/dir/${child.name}`).text();
      if (text) openedEntries.push({ contentRootPath, openedDataList: JSON.parse(text) });
    }
  } catch (err) {
    console.warn('[initData] Failed to restore openedList files:', err);
  }
  dataAny.openedList = openedEntries;
  return dataAny;
}


// 调试 agent-only 分支：默认关闭，访问时加 ?ao=1 开启（需刷新页面生效）。
const ao = new URLSearchParams(location.search).get('ao') === '1';

/**
 * 
 * 启动主应用, main.common.ts 中只定义启动入口函数
 */
startAngularApp(initData, undefined, ao);