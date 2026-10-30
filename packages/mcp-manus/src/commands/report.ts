/* eslint-disable no-console -- CLI output */
import picocolors from 'picocolors';

export type Level = 'ok' | 'warn' | 'fail' | 'skip';

export interface Check {
  name: string,
  level: Level,
  detail: string
}

const PAINT: Record<Level, (text: string) => string> = {
  ok: picocolors.green,
  warn: picocolors.yellow,
  fail: picocolors.red,
  skip: picocolors.dim
};

/** One aligned row per check. picocolors drops the colour when stdout is not a terminal or NO_COLOR is set. */
export function printChecks(checks: readonly Check[]): void {
  const width = Math.max(...checks.map((check) => check.name.length));
  for (let i = 0, len = checks.length; i < len; i++) {
    const { name, level, detail } = checks[i];
    console.log(`${PAINT[level](level.toUpperCase().padEnd(4))}  ${name.padEnd(width)}  ${detail}`);
  }
}
