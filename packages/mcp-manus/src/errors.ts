import { extractErrorMessage } from 'foxts/extract-error-message';
import { ManusApiError } from 'manus-api';
import { CredentialError } from './credentials';

export function describeError(error: unknown): string {
  if (error instanceof CredentialError) {
    return error.hint ? `${error.message} ${error.hint}` : error.message;
  }
  if (error instanceof ManusApiError) {
    return `Manus API error ${error.code}${error.status ? ` (HTTP ${error.status})` : ''}: ${error.message}`;
  }
  return extractErrorMessage(error, false) ?? 'Unknown error';
}
