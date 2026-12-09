/**
 * Structured JSON logging (spec 5, observability). The Logger interface is the
 * subset of pino's API the gateway uses, so a pino instance can be passed as
 * `logger` directly. Without one, the guard writes pino-style JSON lines:
 *   {"level":30,"time":1764245000000,"name":"pentos","msg":"...", ...fields}
 * Never pass signatures, private keys or request bodies to a logger.
 */
export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVELS: Record<LogLevel, number> = { debug: 20, info: 30, warn: 40, error: 50, silent: Infinity };

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface JsonLoggerOptions {
  /**
   * Minimum level. Default: PENTOS_LOG_LEVEL, else 'silent' under vitest
   * (VITEST is set) and 'info' otherwise.
   */
  level?: LogLevel;
  /** where lines go, default process.stdout (warn and error to process.stderr) */
  write?: (line: string, level: number) => void;
  name?: string;
}

function defaultLevel(): LogLevel {
  const env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {};
  const l = env.PENTOS_LOG_LEVEL as LogLevel | undefined;
  if (l && l in LEVELS) return l;
  return env.VITEST ? 'silent' : 'info';
}

function defaultWrite(line: string, level: number) {
  const out = level >= LEVELS.warn ? process.stderr : process.stdout;
  out.write(line + '\n');
}

/** A pino-compatible one-line-JSON logger with no dependencies. */
export function jsonLogger(opts: JsonLoggerOptions = {}): Logger {
  const min = LEVELS[opts.level ?? defaultLevel()];
  const write = opts.write ?? defaultWrite;
  const name = opts.name ?? 'pentos';
  const at = (level: number) => (obj: object, msg?: string) => {
    if (level < min) return;
    let line: string;
    try {
      line = JSON.stringify({ level, time: Date.now(), name, ...obj, ...(msg ? { msg } : {}) });
    } catch {
      line = JSON.stringify({ level, time: Date.now(), name, msg: msg ?? 'unserialisable log fields' });
    }
    write(line, level);
  };
  return { info: at(LEVELS.info), warn: at(LEVELS.warn), error: at(LEVELS.error) };
}

const REQUEST_ID = /^[A-Za-z0-9._:\-]{1,128}$/;

/** Accept a caller's x-request-id if it is short and plain, otherwise make one. */
export function requestIdFrom(header: string | undefined): string {
  const v = header?.trim();
  if (v && REQUEST_ID.test(v)) return v;
  return globalThis.crypto.randomUUID();
}
