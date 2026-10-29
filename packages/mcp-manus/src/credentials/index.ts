import process from 'node:process';
import { extractErrorMessage } from 'foxts/extract-error-message';
import { noop } from 'foxts/noop';
import type { BridgeConfig } from '../config/config';
import type { ExecFile } from './exec';
import { readKeychainPassword } from './keychain';
import type { KeychainLocation } from './keychain';
import { findOp, readOnePasswordSecret } from './onepassword';

export type CredentialSource = 'env' | BridgeConfig['credentials']['source'];

export interface CredentialErrorOptions extends ErrorOptions {
  /** How to fix it, shown after the message. */
  hint?: string
}

export class CredentialError extends Error {
  readonly hint: string | undefined;

  constructor(message: string, options: CredentialErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'CredentialError';
    this.hint = options.hint;
  }
}

export interface CredentialProvider {
  readonly source: CredentialSource,
  /** Lazy: nothing is read before the first call. The key then stays in process memory only (design D15.1). */
  getApiKey(): Promise<string>,
  /** Drops the cached key so the next call reads it again, e.g. after a 401. */
  invalidate(): void
}

export interface CredentialProviderDeps {
  env?: NodeJS.ProcessEnv,
  exec?: ExecFile
}

async function readFromKeychain(location: KeychainLocation, exec?: ExecFile): Promise<string> {
  const key = await readKeychainPassword(location, exec);
  if (key) return key;
  throw new CredentialError(
    `No API key in the macOS Keychain (service "${location.service}", account "${location.account}").`,
    { hint: `Store it from your own terminal: security add-generic-password -U -s ${location.service} -a ${location.account} -w` }
  );
}

async function readFromOnePassword(options: BridgeConfig['credentials']['onepassword'], env: NodeJS.ProcessEnv, exec?: ExecFile): Promise<string> {
  if (!options.reference) {
    throw new CredentialError('No 1Password secret reference is configured.', { hint: 'Run `mcp-manus setup`.' });
  }
  const opPath = await findOp(options.op_path, env);
  if (!opPath) {
    throw new CredentialError('The 1Password CLI (op) was not found.', { hint: 'Install it, or set credentials.onepassword.op_path in the config.' });
  }
  const key = await readOnePasswordSecret({ opPath, reference: options.reference, account: options.account }, exec);
  if (key) return key;
  throw new CredentialError(`1Password returned an empty value for ${options.reference}.`);
}

/**
 * Reads the API key from the one configured source (design D15). `MANUS_API_KEY` overrides it.
 * Sources are never tried in turn, so it is always clear which key is in use.
 */
export function createCredentialProvider(credentials: BridgeConfig['credentials'], deps: CredentialProviderDeps = {}): CredentialProvider {
  const env = deps.env ?? process.env;
  const envKey = env.MANUS_API_KEY;
  if (envKey) {
    return { source: 'env', getApiKey: () => Promise.resolve(envKey), invalidate: noop };
  }

  const read = credentials.source === '1password'
    ? () => readFromOnePassword(credentials.onepassword, env, deps.exec)
    : () => readFromKeychain(credentials.keychain, deps.exec);

  let cached: string | undefined;
  let inflight: Promise<string> | undefined;

  return {
    source: credentials.source,
    getApiKey() {
      if (cached) return Promise.resolve(cached);
      // Concurrent callers share one read, so 1Password prompts at most once per process.
      inflight ??= read()
        .then((key) => {
          cached = key;
          return key;
        })
        .catch((error: unknown) => {
          throw error instanceof CredentialError ? error : new CredentialError(extractErrorMessage(error, false) ?? 'Could not read the API key.', { cause: error });
        })
        .finally(() => {
          inflight = undefined;
        });
      return inflight;
    },
    invalidate() {
      cached = undefined;
    }
  };
}
