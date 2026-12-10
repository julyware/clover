import { CliUsageError } from '../errors.js';

/**
 * `clover serve` 的解析结果。
 *
 * `serve` 与「无参数」走同一条启动路径，区别只在于选项可以显式写出来。
 * 选项只落到源码里**已经存在**的环境变量上，不引入新的配置层。
 */
export interface ServeCommandOptions {
  /** 监听端口（写入 `PORT`）。 */
  port?: number;
  /** 只读模式（写入 `CLOVER_READONLY`）。 */
  readonly: boolean;
  /** 静态资源目录（写入 `CLOVER_STATIC_DIR`），覆盖调用方默认的目录。 */
  staticDir?: string;
}

/** `clover serve --help` 的帮助文本。 */
export const SERVE_HELP = [
  'Usage:',
  '  clover serve [options]',
  '',
  'Options:',
  '  -p, --port N   Set the server port (default 5178)',
  '      --readonly Serve in read-only mode (no file writes)',
  '      --static-dir <dir>  Serve built web assets from this directory',
  '  -h, --help     Show this help message',
].join('\n');

/**
 * 解析 `clover serve` 的参数。
 *
 * 未识别的选项一律报错——静默忽略会让用户以为设置生效了。
 */
export function parseServeArgs(args: readonly string[]): ServeCommandOptions {
  let port: number | undefined;
  let readonly = false;
  let staticDir: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--readonly') {
      readonly = true;
      continue;
    }
    if (arg === '--static-dir') {
      const value = args[++i];
      if (value === undefined || value.startsWith('-')) {
        throw new CliUsageError(`Missing value for ${arg}`);
      }
      staticDir = value;
      continue;
    }
    if (arg.startsWith('--static-dir=')) {
      const value = arg.slice('--static-dir='.length);
      if (!value) throw new CliUsageError(`Missing value for --static-dir`);
      staticDir = value;
      continue;
    }
    if (arg === '-p' || arg === '--port') {
      const raw = args[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
        throw new CliUsageError(`Invalid port: ${raw ?? ''}`);
      }
      port = parsed;
      continue;
    }
    if (arg.startsWith('--port=')) {
      const raw = arg.slice('--port='.length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
        throw new CliUsageError(`Invalid port: ${raw}`);
      }
      port = parsed;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(`Unknown option: ${arg}`);
    }

    throw new CliUsageError(`Unexpected argument: ${arg}`);
  }

  return { port, readonly, staticDir };
}

/**
 * 把 serve 选项落到既有环境变量上。
 *
 * 只写源码里已经在读的 key：
 * - `PORT`（可用 `portEnvKey` 覆盖）：`createServer` 用它决定监听端口；
 * - `CLOVER_READONLY`：`setupServerMiddleware` 用它决定文件服务是否只读；
 * - `CLOVER_STATIC_DIR`：`setupServerMiddleware` 用它覆盖默认的静态资源目录。
 */
export function applyServeOptions(
  options: ServeCommandOptions,
  env: NodeJS.ProcessEnv = process.env,
  portEnvKey = 'PORT',
): void {
  if (options.port !== undefined) {
    env[portEnvKey] = String(options.port);
  }
  if (options.readonly) {
    env['CLOVER_READONLY'] = 'true';
  }
  if (options.staticDir !== undefined) {
    env['CLOVER_STATIC_DIR'] = options.staticDir;
  }
}
