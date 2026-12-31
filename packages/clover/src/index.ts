/**
 * 当本项目导出为依赖时, 需要添加此index.ts文件，方便第三方应用加载内部js脚本
 * inlined-styles.ts需要在运行npm run build:common才会生成
 */
import { DocModelType } from './app/shared/model';
import type { CloverApi } from './app/clover-api';
import { GLOBAL_STYLES } from './inlined-styles';

export type { CloverApi, CloverLoadSessionOptions } from './app/clover-api';

const appendInlineStyle = (text: string) => {
  // 动态创建 <style> 标签并插入全局样式
  const styleEl = document.createElement('style');
  styleEl.textContent = text;
  document.head.appendChild(styleEl);
};

/**
 * Split a selector list on top-level commas (ignoring commas inside `(...)` / `[...]`).
 */
function splitTopLevelSelectors(selectorText: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let buf = '';
  let quote: string | null = null;
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i];
    if (quote) {
      buf += ch;
      if (ch === quote && selectorText[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) {
      out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf.trim());
  return out.filter(Boolean);
}

/**
 * Rewrite a single selector so it only matches inside the embed root:
 * `html` / `body` / `:root` / `:host` leading tokens map onto the root itself,
 * everything else is prefixed with `${root} `.
 */
function scopeSelector(selector: string, root: string): string {
  let s = selector.trim();
  if (/^(?::root|:host|html|body)\b/.test(s)) {
    s = s.replace(
      /^(?::root|:host|html|body)\b(?:\s+(?::root|:host|html|body)\b)*/,
      root,
    );
    // Map any remaining bare leading element selectors (`html body x`) as descendants of root.
    return s;
  }
  if (s === '*') return `${root} *`;
  return `${root} ${s}`;
}

/**
 * Scope a stylesheet to a root selector. Conditional at-rules are traversed;
 * `@keyframes` / `@font-face` / `@property` blocks are kept verbatim.
 */
function scopeGlobalStyles(css: string, root: string): string {
  let out = '';
  let i = 0;
  const n = css.length;

  while (i < n) {
    if (/\s/.test(css[i])) {
      out += css[i++];
      continue;
    }
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }

    // Read prelude up to `{` or `;`.
    let j = i;
    let quote: string | null = null;
    let paren = 0;
    while (j < n) {
      const ch = css[j];
      if (quote) {
        if (ch === quote && css[j - 1] !== '\\') quote = null;
        j++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j++;
        continue;
      }
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      if (paren === 0 && (ch === '{' || ch === ';')) break;
      j++;
    }
    if (j >= n) {
      out += css.slice(i);
      break;
    }
    const prelude = css.slice(i, j).trim();
    if (css[j] === ';') {
      out += css.slice(i, j + 1);
      i = j + 1;
      continue;
    }

    // Find matching closing brace.
    let depth = 0;
    let k = j;
    let q2: string | null = null;
    for (; k < n; k++) {
      const ch = css[k];
      if (q2) {
        if (ch === q2 && css[k - 1] !== '\\') q2 = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q2 = ch;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    const body = css.slice(j + 1, k);
    if (prelude.startsWith('@')) {
      if (/^@(media|supports|container|layer|document|scope)\b/.test(prelude)) {
        out += `${prelude}{${scopeGlobalStyles(body, root)}}`;
      } else {
        out += `${prelude}{${body}}`;
      }
    } else {
      const scoped = splitTopLevelSelectors(prelude)
        .map((s) => scopeSelector(s, root))
        .join(', ');
      out += `${scoped}{${body}}`;
    }
    i = k + 1;
  }
  return out;
}

const createAppRoot = (domId: string, agentOnly = false) => {
  if(!domId || domId.trim() == "") {
    console.error("Cannot find dom id to create the editor.Please make sure dom id exist.")
    return;
  }

  const container = document.createElement('app-root');
  container.style.display = agentOnly ? 'flex' : 'block';
  container.style.flexDirection = 'column';
  container.style.height = agentOnly ? '100%' : '100vh';
  container.setAttribute('data-clover-mode', agentOnly ? 'agent-only' : 'full');

  const parent = document.getElementById(domId);
  if(parent) {
    parent.appendChild(container);
  }
}

export const Clover = (
  domId: string,
  doc?: DocModelType,
  fileName?: string,
  ao?: boolean,
  serverUrl?: string,
  sessionlistView = true,
  onReady?: (api: CloverApi) => void,
) => {
  const agentOnly = !!ao;

  // Embedded (agent-only) mode must not restyle the host page: Clover's global
  // reset sets html/body/body font-size/color/height and would make the host
  // page jump the moment Clover is mounted. Scope it to the embed root instead.
  if (agentOnly) {
    const root = `#${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(domId) : domId}`;
    appendInlineStyle(scopeGlobalStyles(GLOBAL_STYLES, root));
  } else {
    appendInlineStyle(GLOBAL_STYLES);
  }

  // 创建根元素
  createAppRoot(domId, agentOnly);

  // @ts-ignore: js is generated in dist/
  return import('./browser/main.js')
    .then(m => {
      return m.startAngularApp(doc, fileName, agentOnly, serverUrl, sessionlistView, onReady);
    })
    .catch(err => {
      console.error('Cannot import ', err);
    });
}
