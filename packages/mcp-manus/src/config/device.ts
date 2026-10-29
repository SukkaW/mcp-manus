import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

/** Electron userData of Manus Desktop ("Manus Studio"); `deviceId` is what `execution_environment.device_id` expects (C12). */
export const DESKTOP_LOCAL_STORAGE_FILE = path.join(homedir(), 'Library', 'Application Support', 'Manus', 'localStorage.json');

/** Returns `undefined` when Desktop is not installed or has no device ID yet. */
export async function readDesktopDeviceId(file: string = DESKTOP_LOCAL_STORAGE_FILE): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const json = JSON.parse(text) as { deviceId?: unknown };
  return typeof json.deviceId === 'string' && json.deviceId !== '' ? json.deviceId : undefined;
}
