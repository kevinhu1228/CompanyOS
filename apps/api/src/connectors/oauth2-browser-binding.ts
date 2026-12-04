import { createHash } from 'node:crypto';
export function browserBoundVerifier(verifier: string, browserBinding?: string): string {
  return browserBinding ? JSON.stringify({ verifier, browserHash: createHash('sha256').update(browserBinding).digest('hex') }) : verifier;
}
export function browserBindingMatches(verifier: string, binding?: string): boolean {
  if (!verifier.startsWith('{')) return true;
  const bound = JSON.parse(verifier) as { browserHash: string };
  return !!binding && createHash('sha256').update(binding).digest('hex') === bound.browserHash;
}
export function unboundVerifier(value: string): string {
  return value.startsWith('{') ? (JSON.parse(value) as { verifier: string }).verifier : value;
}
