/**
 * Approval tokens: a destructive or out-of-scope AI batch may only be applied with a token the server
 * minted for exactly that user, app, expected revision and command batch. Any change to one of them
 * (another batch, a newer revision, another person) invalidates the approval.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ApprovalScope {
  userId: string;
  appId: string;
  expectedRevision: number;
  commands: unknown;
}

const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  );

export function mintApprovalToken(scope: ApprovalScope, secret: string): string {
  return createHmac('sha256', secret)
    .update(`v2-approval|${scope.userId}|${scope.appId}|${scope.expectedRevision}|${canonical(scope.commands)}`)
    .digest('base64url');
}

export function verifyApprovalToken(token: string | undefined, scope: ApprovalScope, secret: string): boolean {
  if (!token) return false;
  const expected = Buffer.from(mintApprovalToken(scope, secret));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
