import { extractErrorMessage } from 'foxts/extract-error-message';
import { ManusApiError } from 'manus-api';
import { CredentialError } from './credentials';

/** A problem the caller can fix by changing its arguments or its setup; becomes an `isError` tool result. */
export class BridgeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BridgeError';
  }
}

export function describeError(error: unknown): string {
  if (error instanceof CredentialError) {
    return error.hint ? `${error.message} ${error.hint}` : error.message;
  }
  if (error instanceof ManusApiError) {
    return `Manus API error ${error.code}${error.status ? ` (HTTP ${error.status})` : ''}: ${error.message}`;
  }
  return extractErrorMessage(error, false) ?? 'Unknown error';
}
