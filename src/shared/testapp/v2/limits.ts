/**
 * Schema limits, security constants, and shared primitive validators for App Studio V2.
 * Mirrors V1 safety rules from `design/customize.ts` while bounding recursive trees.
 */
import { z } from 'zod';

export const V2_LIMITS = {
  maxBytes: 192 * 1024,
  codeMaxBytes: 30_000,
  maxTreeDepth: 12,
  maxComponentsPerScreen: 200,
  maxTotalComponents: 800,
  maxScreens: 25,
  maxDataSources: 40,
  maxWorkflows: 60,
  maxCommandsPerBatch: 50,
  maxTabs: 8,
} as const;

export const UNSAFE_CSS =
  /@import|expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|<\/?\s*style|<\/?\s*script|url\(\s*['"]?\s*(?!https:)/i;

export const safeCss = z
  .string()
  .max(V2_LIMITS.codeMaxBytes)
  .refine((v) => !UNSAFE_CSS.test(v), 'CSS may not use @import, scripts or non-https url()');

export const hexColor = z
  .string()
  .regex(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i, 'Use a hex colour like #1E40AF');

export const shortText = (max: number) => z.string().max(max);

export const httpsUrl = z
  .string()
  .max(2000)
  .regex(/^https:\/\/[^\s"'<>]+$/i, 'Links and images must use https://');

export const safeIcon = z.string().regex(/^[a-z0-9_]{1,40}$/);

export const stableId = z.string().regex(/^[\w.:#\- ]{1,160}$/);

export const SAFE_TRANSFORMS = ['none', 'trim', 'upper', 'lower', 'currency', 'date', 'number', 'count'] as const;
export type SafeTransform = (typeof SAFE_TRANSFORMS)[number];
