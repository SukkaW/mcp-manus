import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

/** Bytes under `dir`, following no symlinks; unreadable entries count as zero. */
export async function directorySize(dir: string): Promise<number> {
  let total = 0;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  for (let i = 0, len = names.length; i < len; i++) {
    const entry = path.join(dir, names[i]);
    let info;
    try {
      // eslint-disable-next-line no-await-in-loop -- sequential walk keeps file handles low
      info = await stat(entry);
    } catch {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- see above
    total += info.isDirectory() ? await directorySize(entry) : info.size;
  }
  return total;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${UNITS[unit]}`;
}
