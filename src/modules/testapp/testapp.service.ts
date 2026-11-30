import { isDeepStrictEqual } from 'node:util';
import { Prisma } from '@prisma/client';
import { applyComponentCommands } from '../../shared/testapp/design/component-commands';
import { designEvidence } from './ai.service';
import { AppDefinitionV2, analyzeChangeImpact, applyCommandBatch, buildApiCatalog, verifyApprovalToken, isAppDefinitionV2, lintDefinition, readAppDefinition, fieldsResolverFromCatalog } from '../../shared/testapp/v2';
import { TestApp, TestAppSession } from '@prisma/client';
import { env } from '../../config/env';
import { json, prisma } from '../../core/database/prisma';
import { BadRequest, Conflict, Forbidden, NotFound } from '../../core/errors/http-error';
import { diffContracts } from '../../shared/testapp/contract';
import { redact } from '../../shared/testapp/ai';
import { generateApp, savedResponse } from '../../shared/testapp/generate';
import { withDesign } from '../../shared/testapp/design/design';
import { buildReport } from '../../shared/testapp/report';
import type { Customization } from '../../shared/testapp/design/customize';
import { MockCtx, MockState, createInitialState, invoke } from '../../shared/testapp/mock';
import { CustomTest, TestResult, compareRuns, coverageOf, createMockProbe, runMockTests } from '../../shared/testapp/testing';
import { validateRule } from '../../shared/testapp/custom-rules';
import { BUILTIN_RULES } from '../../shared/testapp/rules';
import { compareResponses, isSafeMethod } from '../../shared/testapp/real';
import { validateAgainst } from '../../shared/testapp/contract';
import { ActionDef, Bundle, Override } from '../../shared/testapp/types';
import { REAL_LIMITS, assertRealEnabled, executeReal, loadRealContext, realSettingsOf } from './real.service';
import { hashOf, isObj } from '../../shared/testapp/util';
import { assertCollectionAccess } from '../collections/collection.access';
import { collectionService } from '../collections/collection.service';
import { assertWorkspaceMember } from '../workspaces/workspace.access';
import { aiService } from './ai.service';
import { InvokeInput } from './testapp.schema';

export const TESTAPP_LIMITS = { appsPerWorkspace: 20, versionsPerApp: 20, sessionsPerUserApp: 10, sessionTtlMs: 24 * 3600 * 1000, logEntries: 200, runsPerApp: 50 };

/** Any workspace member can read; `viewer`s cannot change anything. */
async function access(userId: string, id: string, write = false): Promise<TestApp> {
  const app = await prisma.testApp.findUnique({ where: { id } });
  if (!app) throw NotFound('Test app not found');
  const member = await assertWorkspaceMember(userId, app.workspaceId);
  if (write && member.role === 'viewer') throw Forbidden('Viewers cannot change test apps');
  return app;
}

async function writable(userId: string, collectionId: string) {
  const collection = await assertCollectionAccess(userId, collectionId);
  const member = await assertWorkspaceMember(userId, collection.workspaceId);
  if (member.role === 'viewer') throw Forbidden('Viewers cannot generate test apps');
  return collection;
}

const toOverrides = (rows: { target: string; decision: unknown }[]): Override[] => rows.map((r) => ({ target: r.target, decision: r.decision as Override['decision'] }));

async function version(appId: string, versionId: string | null | undefined) {
  const v = await prisma.testAppVersion.findFirst({ where: versionId ? { id: versionId, testAppId: appId } : { testAppId: appId }, orderBy: { version: 'desc' } });
  if (!v) throw NotFound('Version not found');
  return v;
}

const bundleOf = (v: { model: unknown; contract: unknown; graph: unknown; schema: unknown; stats: unknown }): Bundle => ({ model: v.model, contract: v.contract, graph: v.graph, schema: v.schema, stats: v.stats }) as Bundle;
const ctxOf = (v: Parameters<typeof bundleOf>[0], settings: unknown): MockCtx => ({ ...bundleOf(v), settings: isObj(settings) ? (settings as MockCtx['settings']) : undefined });

const summary = (b: Bundle) => ({ stats: b.stats, warnings: b.model.warnings, review: b.schema.review, conflicts: b.schema.conflicts, screens: b.schema.screens.map((s) => ({ id: s.id, title: s.title, kind: s.kind, sources: s.sources })) });

/** Builds a bundle from the live collection (source is only read, never written). */
async function buildFromCollection(collectionId: string, overrides: Override[], seed: number, settings?: unknown) {
  const collectionJson = await collectionService.toPostman(collectionId);
  const s = (isObj(settings) ? settings : {}) as { customRules?: unknown[]; disabledRules?: string[] };
  return { bundle: generateApp(collectionJson, { perRequest: true, overrides, seed, sourceHash: hashOf(collectionJson), customRules: s.customRules, disabledRules: s.disabledRules }), sourceHash: hashOf(collectionJson) };
}

const settingsOf = (app: TestApp) => (isObj(app.settings) ? app.settings : {}) as { customRules?: any[]; disabledRules?: string[]; customTests?: CustomTest[]; validation?: 'lenient' | 'strict'; rows?: number };

function orphanOverrides(bundle: Bundle, overrides: Override[]) {
  const known = new Set([...bundle.model.endpoints.map((e) => e.key), ...bundle.schema.screens.map((s) => s.id)]);
  return overrides.filter((o) => !known.has(o.target)).map((o) => o.target);
}

const castInput = (kind: string, v: unknown) => {
  if (v === '' || v === undefined || v === null) return undefined;
  if (kind === 'number') return Number.isNaN(Number(v)) ? v : Number(v);
  if (kind === 'checkbox') return v === true || v === 'true';
  if (kind === 'textarea' && typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v;
};

function requestFromAction(action: ActionDef, values: Record<string, unknown>) {
  const pathParams: Record<string, string> = Object.create(null);
  const query: Record<string, string> = Object.create(null);
  const queryEntries: [string, string][] = [];
  const body: Record<string, unknown> = Object.create(null);
  const headers: Record<string, string> = Object.create(null);
  let rawBody: unknown;
  for (const f of action.inputs) {
    const raw = values[f.key ?? f.name];
    if (f.rawBody) {
      rawBody = raw;
      continue;
    }
    const v = action.kind === 'request' && typeof raw === 'string' && ['header', 'query', 'form'].includes(f.in) ? raw : castInput(f.input, raw);
    if (v === undefined) continue;
    if (f.in === 'path') pathParams[f.name] = String(v);
    else if (f.in === 'query') {
      query[f.name] = String(v);
      queryEntries.push([f.name, String(v)]);
    }
    else if (f.in === 'header') headers[f.name] = String(v);
    else if (f.in === 'body' || f.in === 'form') body[f.name] = v;
  }
  return { pathParams, query, queryEntries, body, headers, rawBody };
}

/** Tokens and passwords in a captured answer never become part of the collection. */
const SECRET_KEY = /(pass(word)?|secret|token|authorization|api[-_]?key|otp|pin)$/i;
function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (Array.isArray(value)) return value.map((x) => redactSecrets(x, depth + 1));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) && typeof v === 'string' ? '[REDACTED]' : redactSecrets(v, depth + 1)]));
  return value;
}

/** Migration options for reading a design as V2. A V1 design also gets the API's real fields, so sections that named no card roles bind the right fields. */
async function migrationOptions(app: { id: string; currentVersionId: string | null }, design: unknown) {
  const base = { sourceVersionId: app.currentVersionId || 'unknown' };
  if (isAppDefinitionV2(design)) return base;
  try {
    const v = await version(app.id, app.currentVersionId);
    return { ...base, fieldsFor: fieldsResolverFromCatalog(buildApiCatalog(bundleOf(v as any))) };
  } catch {
    return base; // without the catalog the migration keeps its defaults
  }
}

export const testAppService = {
  async analyze(userId: string, collectionId: string) {
    await assertCollectionAccess(userId, collectionId);
    const { bundle } = await buildFromCollection(collectionId, [], 1);
    return summary(bundle);
  },

  async list(userId: string, workspaceId: string) {
    await assertWorkspaceMember(userId, workspaceId);
    const apps = await prisma.testApp.findMany({ where: { workspaceId }, orderBy: { updatedAt: 'desc' }, include: { versions: { orderBy: { version: 'desc' }, take: 1, select: { id: true, version: true, stats: true, createdAt: true, sourceHash: true } } } });
    return apps.map(({ versions, ...a }) => ({ ...a, latest: versions[0] || null }));
  },

  async create(userId: string, input: { collectionId: string; name?: string; seed: number }) {
    const collection = await writable(userId, input.collectionId);
    const count = await prisma.testApp.count({ where: { workspaceId: collection.workspaceId } });
    if (count >= TESTAPP_LIMITS.appsPerWorkspace) throw Forbidden(`A workspace can have up to ${TESTAPP_LIMITS.appsPerWorkspace} test apps.`);
    const { bundle, sourceHash } = await buildFromCollection(collection.id, [], input.seed);
    const design = await aiService.initialDesign(collection.workspaceId, userId, bundle, input.name || collection.name);
    const app = await prisma.testApp.create({ data: { workspaceId: collection.workspaceId, collectionId: collection.id, name: input.name || `${collection.name} — Test App`, createdById: userId, settings: design ? json({ design }) : {} } });
    const v = await testAppService.saveVersion(app.id, 1, bundle, sourceHash, input.seed, userId);
    await prisma.testApp.update({ where: { id: app.id }, data: { currentVersionId: v.id } });
    return { designSource: design ? 'ai' : 'standard', app: { ...app, currentVersionId: v.id }, version: { id: v.id, version: 1 }, ...summary(bundle) };
  },

  saveVersion(testAppId: string, n: number, bundle: Bundle, sourceHash: string, seed: number, userId: string) {
    return prisma.testAppVersion.create({
      data: {
        testAppId, version: n, sourceHash, seed, createdById: userId,
        contractVersion: bundle.contract.version, ruleSetVersion: bundle.schema.app.ruleSetVersion,
        model: json(bundle.model), contract: json(bundle.contract), graph: json(bundle.graph), schema: json(bundle.schema), stats: json(bundle.stats),
      },
    });
  },

  async get(userId: string, id: string) {
    const app = await access(userId, id);
    const v = await version(id, app.currentVersionId);
    const overrides = await prisma.testAppOverride.findMany({ where: { testAppId: id } });
    const collection = await prisma.collection.findUnique({ where: { id: app.collectionId }, select: { id: true, name: true, deletedAt: true } });
    return { app, version: { id: v.id, version: v.version, sourceHash: v.sourceHash, contractVersion: v.contractVersion, ruleSetVersion: v.ruleSetVersion, seed: v.seed, createdAt: v.createdAt, stats: v.stats }, schema: withDesign(v.schema as any, v.model), customization: (settingsOf(app) as { design?: unknown }).design ?? null, warnings: (v.model as any).warnings, overrides, collection };
  },

  async versionPart(userId: string, id: string, n: number, part: string) {
    await access(userId, id);
    const v = await prisma.testAppVersion.findUnique({ where: { testAppId_version: { testAppId: id, version: n } } });
    if (!v) throw NotFound('Version not found');
    if (!['schema', 'contract', 'graph', 'model', 'stats'].includes(part)) throw BadRequest('Unknown part');
    return (v as any)[part];
  },

  async versions(userId: string, id: string) {
    await access(userId, id);
    return prisma.testAppVersion.findMany({ where: { testAppId: id }, orderBy: { version: 'desc' }, select: { id: true, version: true, sourceHash: true, contractVersion: true, ruleSetVersion: true, stats: true, createdAt: true } });
  },

  /** The owner's design studio changes (null resets to the generated design). */
  async componentCommands(userId: string, id: string, batch: Parameters<typeof applyComponentCommands>[0]) {
    const app = await access(userId, id, true);
    const v = await version(id, app.currentVersionId);
    const design = withDesign(v.schema as any, v.model).design;
    try {
      return { customization: applyComponentCommands(batch, design!) };
    } catch (error) {
      throw BadRequest(error instanceof Error ? error.message : 'Invalid component command');
    }
  },

  async saveDesign(userId: string, id: string, customization: Customization | AppDefinitionV2 | null, expected?: Customization | AppDefinitionV2 | null) {
    const app = await access(userId, id, true);
    const settings = { ...settingsOf(app) } as Record<string, unknown>;
    if (expected !== undefined && !isDeepStrictEqual(expected, settings.design ?? null)) throw Conflict('The saved design changed. Reload before saving.');
    const existing = settings.design as { v?: number; revision?: number } | undefined;
    // A full V2 definition must always move the revision forward, with or without `expected`, so PUT cannot rewind or replay a design.
    if (isAppDefinitionV2(customization) && isAppDefinitionV2(existing)) {
      const incomingRev = customization.revision ?? 0;
      if (incomingRev <= (existing.revision ?? 0)) {
        throw Conflict(`Stale V2 revision: incoming ${incomingRev}, current is ${existing.revision ?? 0}.`);
      }
    }
    const existingIsDefinition = isAppDefinitionV2(existing);
    // Keep the pre-V2 design so it can be restored: first move to card-components v2, or first move to a full V2 definition.
    if (customization?.v === 2 && !existingIsDefinition && (existing?.v !== 2 || (isAppDefinitionV2(customization) && settings.previousV1 === undefined))) settings.previousV1 = settings.design ?? null;
    if (customization) settings.design = customization;
    else delete settings.design;
    const updated = await prisma.testApp.updateMany({ where: { id, updatedAt: app.updatedAt, settings: { equals: app.settings === null ? Prisma.AnyNull : app.settings as Prisma.InputJsonValue } }, data: { settings: json(settings) } });
    if (!updated.count) throw Conflict('The app changed during save. Reload and retry.');
    return { customization };
  },

  /** The redacted API catalog (endpoints, array paths and item fields) the studio uses for visual data binding. */
  async catalogV2(userId: string, id: string) {
    const app = await access(userId, id);
    const v = await version(id, app.currentVersionId);
    return buildApiCatalog(bundleOf(v as any));
  },

  /** The design plan for this API (pattern, direction, screens, gaps), read-only. */
  async blueprintV2(userId: string, id: string) {
    const app = await access(userId, id);
    const v = await version(id, app.currentVersionId);
    const bundle = bundleOf(v as any);
    return designEvidence(bundle, buildApiCatalog(bundle));
  },

  /** Visual feedback on the saved design. Reads only; V1 designs are linted through their in-memory V2 form. */
  async lintDesignV2(userId: string, id: string) {
    const { definition } = await this.readDesignV2(userId, id);
    const issues = lintDefinition(definition);
    return { issues, summary: { errors: issues.filter((i) => i.severity === 'error').length, warnings: issues.filter((i) => i.severity === 'warning').length, info: issues.filter((i) => i.severity === 'info').length } };
  },

  /** Non-mutating version-aware reader: returns AppDefinitionV2 in memory without overwriting V1 storage. */
  async readDesignV2(userId: string, id: string) {
    const app = await access(userId, id);
    const settings = settingsOf(app) as { design?: unknown };
    const read = readAppDefinition(settings.design ?? null, await migrationOptions(app, settings.design));
    if (!read.ok) throw BadRequest(read.error);
    return { definition: read.definition, sourceVersion: read.sourceVersion };
  },

  /** Applies an atomic V2 command batch with expectedRevision concurrency, requestId idempotency, and V1 preservation. */
  async applyV2Commands(
    userId: string,
    id: string,
    input: { commands: Parameters<typeof applyCommandBatch>[1]; expectedRevision?: number; requestId?: string; approvalToken?: string }
  ) {
    const app = await access(userId, id, true);
    const settings = { ...settingsOf(app) } as Record<string, unknown>;
    const payloadHash = input.requestId ? hashOf({ commands: input.commands, expectedRevision: input.expectedRevision }) : undefined;
    const lastReq = settings.lastV2CommandResult as { requestId: string; payloadHash?: string; result: unknown } | undefined;
    if (input.requestId && lastReq?.requestId === input.requestId) {
      if (lastReq.payloadHash !== payloadHash) {
        throw Conflict('Request ID was already used with a different command payload.');
      }
      return lastReq.result as { definition: AppDefinitionV2; inverseBatch: unknown[]; changes: string[] };
    }
    const current = readAppDefinition(settings.design ?? null, await migrationOptions(app, settings.design));
    if (!current.ok) throw BadRequest(current.error);
    const applied = applyCommandBatch(current.definition, input.commands, { expectedRevision: input.expectedRevision });
    if (!applied.ok) {
      if (applied.code === 'REVISION_CONFLICT') throw Conflict(applied.error);
      throw BadRequest(applied.error);
    }
    // Destructive or out-of-scope batches need an approval minted for exactly this user, app, revision and batch.
    const impact = analyzeChangeImpact(current.definition, applied.definition, input.commands as Parameters<typeof analyzeChangeImpact>[2]);
    if (impact.destructive || impact.outOfScope) {
      const ok = verifyApprovalToken(input.approvalToken, { userId, appId: id, expectedRevision: current.definition.revision, commands: input.commands }, env.jwtSecret);
      if (!ok) throw Forbidden('This change needs approval. The approval is missing, stale, or was granted for a different change.');
    }
    if (!isAppDefinitionV2(settings.design) && settings.previousV1 === undefined) {
      settings.previousV1 = settings.design ?? null;
    }
    const result = { definition: applied.definition, inverseBatch: applied.inverseBatch, changes: applied.changes };
    settings.design = applied.definition;
    if (input.requestId) {
      settings.lastV2CommandResult = { requestId: input.requestId, payloadHash, result };
    }
    const updated = await prisma.testApp.updateMany({
      where: { id, updatedAt: app.updatedAt, settings: { equals: app.settings === null ? Prisma.AnyNull : (app.settings as Prisma.InputJsonValue) } },
      data: { settings: json(settings) },
    });
    if (!updated.count) throw Conflict('The app changed during save. Reload and retry.');
    return result;
  },

  /** Versions people published from this app's share links. */
  async remixes(userId: string, id: string) {
    await access(userId, id);
    return prisma.testAppRemix.findMany({ where: { testAppId: id }, orderBy: { createdAt: 'desc' }, take: 100, select: { id: true, name: true, author: true, shareId: true, customization: true, createdAt: true } });
  },

  async update(userId: string, id: string, input: { name?: string; settings?: Record<string, unknown> }) {
    const app = await access(userId, id, true);
    // Pointing the app at a real backend is a workspace-admin decision.
    if (input.settings && 'real' in input.settings) {
      const member = await assertWorkspaceMember(userId, app.workspaceId);
      if (member.role !== 'admin') throw Forbidden('Only workspace admins can configure Real API mode');
    }
    return prisma.testApp.update({ where: { id }, data: { ...(input.name ? { name: input.name } : {}), ...(input.settings ? { settings: json({ ...(isObj(app.settings) ? app.settings : {}), ...input.settings }) } : {}) } });
  },

  /* ----------------------------- rules ----------------------------- */

  async rules(userId: string, id: string) {
    const app = await access(userId, id);
    const s = settingsOf(app);
    return {
      custom: s.customRules || [],
      disabled: s.disabledRules || [],
      builtin: BUILTIN_RULES.map((r) => ({ id: r.id, name: r.name, description: r.description, priority: r.priority, enabled: !(s.disabledRules || []).includes(r.id), version: r.version })),
    };
  },

  async saveRules(userId: string, id: string, input: { custom: unknown[]; disabled: string[] }) {
    const app = await access(userId, id, true);
    const known = new Set(BUILTIN_RULES.map((r) => r.id));
    const unknown = input.disabled.filter((d) => !known.has(d));
    if (unknown.length) throw BadRequest(`Unknown built-in rule(s): ${unknown.join(', ')}`);
    const problems: { ruleId: string; errors: string[] }[] = [];
    const ids = new Set<string>();
    input.custom.forEach((r) => {
      const errors = validateRule(r);
      const rid = String((r as { id?: unknown })?.id);
      if (ids.has(rid)) errors.push('duplicate rule id');
      ids.add(rid);
      if (errors.length) problems.push({ ruleId: rid, errors });
    });
    if (problems.length) throw BadRequest(`Invalid rule(s): ${problems.map((p) => `${p.ruleId}: ${p.errors.join('; ')}`).join(' | ')}`);
    await prisma.testApp.update({ where: { id }, data: { settings: json({ ...settingsOf(app), customRules: input.custom, disabledRules: input.disabled }) } });
    return { ok: true, note: 'Rules apply the next time you regenerate.' };
  },

  /** Dry run: what would these rules do to the current collection? Nothing is saved. */
  async previewRules(userId: string, id: string, input: { custom: unknown[]; disabled: string[] }) {
    const app = await access(userId, id);
    const overrides = toOverrides(await prisma.testAppOverride.findMany({ where: { testAppId: id } }));
    const current = await version(id, app.currentVersionId);
    const { bundle } = await buildFromCollection(app.collectionId, overrides, current.seed, { ...settingsOf(app), customRules: input.custom, disabledRules: input.disabled });
    const before = bundleOf(current);
    const changed = Object.keys(bundle.schema.dispositions).filter((k) => before.schema.dispositions[k]?.state !== bundle.schema.dispositions[k].state || before.schema.dispositions[k]?.ruleId !== bundle.schema.dispositions[k].ruleId);
    return {
      matches: bundle.customRules.matches,
      invalid: bundle.customRules.invalid,
      changedEndpoints: changed.map((k) => ({ endpoint: k, from: before.schema.dispositions[k]?.state, to: bundle.schema.dispositions[k].state, rule: bundle.schema.dispositions[k].ruleId })),
      stats: bundle.stats,
    };
  },

  async remove(userId: string, id: string) {
    await access(userId, id, true);
    await prisma.testApp.delete({ where: { id } });
  },

  async setOverride(userId: string, id: string, target: string, decision: Override['decision']) {
    await access(userId, id, true);
    return prisma.testAppOverride.upsert({ where: { testAppId_target: { testAppId: id, target } }, create: { testAppId: id, target, decision: json(decision), createdById: userId }, update: { decision: json(decision) } });
  },

  async removeOverride(userId: string, id: string, target: string) {
    await access(userId, id, true);
    await prisma.testAppOverride.deleteMany({ where: { testAppId: id, target } });
  },

  /** Impact report (preview) or a new immutable version. Approved overrides are re-applied, never dropped silently. */
  async regenerate(userId: string, id: string, opts: { preview: boolean; seed?: number }) {
    const app = await access(userId, id, true);
    const current = await version(id, app.currentVersionId);
    const overrides = toOverrides(await prisma.testAppOverride.findMany({ where: { testAppId: id } }));
    const seed = opts.seed ?? current.seed;
    const { bundle, sourceHash } = await buildFromCollection(app.collectionId, overrides, seed, app.settings);
    const before = bundleOf(current);
    const beforeScreens = new Set(before.schema.screens.map((s) => s.id));
    const afterScreens = new Set(bundle.schema.screens.map((s) => s.id));
    const impact = {
      sourceChanged: sourceHash !== current.sourceHash,
      contractChanges: diffContracts(before.contract, bundle.contract),
      screensAdded: [...afterScreens].filter((s) => !beforeScreens.has(s)),
      screensRemoved: [...beforeScreens].filter((s) => !afterScreens.has(s)),
      orphanOverrides: orphanOverrides(bundle, overrides),
      appliedOverrides: overrides.length,
    };
    if (opts.preview) return { impact, ...summary(bundle) };
    const created = await testAppService.saveVersion(id, current.version + 1, bundle, sourceHash, seed, userId);
    await prisma.testApp.update({ where: { id }, data: { currentVersionId: created.id } });
    const old = await prisma.testAppVersion.findMany({ where: { testAppId: id }, orderBy: { version: 'desc' }, skip: TESTAPP_LIMITS.versionsPerApp, select: { id: true } });
    if (old.length) await prisma.testAppVersion.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
    return { impact, version: { id: created.id, version: created.version }, ...summary(bundle) };
  },

  /* ----------------------------- sessions ----------------------------- */

  async createSession(userId: string, id: string, input: { versionId?: string; seed?: number }) {
    const app = await access(userId, id);
    const v = await version(id, input.versionId || app.currentVersionId);
    const seed = input.seed ?? v.seed;
    const state = createInitialState(ctxOf(v, app.settings), seed);
    const mine = await prisma.testAppSession.findMany({ where: { testAppId: id, ownerId: userId }, orderBy: { createdAt: 'desc' }, skip: TESTAPP_LIMITS.sessionsPerUserApp - 1, select: { id: true } });
    if (mine.length) await prisma.testAppSession.deleteMany({ where: { id: { in: mine.map((m) => m.id) } } });
    const s = await prisma.testAppSession.create({ data: { testAppId: id, versionId: v.id, ownerId: userId, seed, state: json(state), logs: [], expiresAt: new Date(Date.now() + TESTAPP_LIMITS.sessionTtlMs) } });
    return { id: s.id, versionId: v.id, seed, expiresAt: s.expiresAt };
  },

  /** Session for a public share visitor (no user). */
  async createAnonymousSession(testAppId: string, versionId: string, ownerId: string, shareId: string, seed: number | undefined, ttlMs: number) {
    const app = await prisma.testApp.findUniqueOrThrow({ where: { id: testAppId } });
    const v = await prisma.testAppVersion.findUniqueOrThrow({ where: { id: versionId } });
    const useSeed = seed ?? v.seed;
    const state = createInitialState(ctxOf(v, app.settings), useSeed);
    const s = await prisma.testAppSession.create({ data: { testAppId, versionId, ownerId, shareId, seed: useSeed, state: json(state), logs: [], expiresAt: new Date(Date.now() + ttlMs) } });
    return { id: s.id, seed: useSeed, expiresAt: s.expiresAt };
  },

  async session(userId: string, id: string, sessionId: string) {
    const app = await access(userId, id);
    const s = await prisma.testAppSession.findUnique({ where: { id: sessionId } });
    if (!s || s.testAppId !== id || s.ownerId !== userId) throw NotFound('Session not found');
    if (s.expiresAt < new Date()) throw NotFound('Session expired');
    return { app, s };
  },

  async invoke(userId: string, id: string, sessionId: string, input: InvokeInput) {
    const { app, s } = await testAppService.session(userId, id, sessionId);
    return testAppService.invokeOnSession(app, s, input);
  },

  /** Runs one mock call on a loaded session (owner checks are the caller's job). */
  async invokeOnSession(app: TestApp, s: TestAppSession, input: InvokeInput) {
    const v = await prisma.testAppVersion.findUniqueOrThrow({ where: { id: s.versionId } });
    const schema = v.schema as unknown as Bundle['schema'];
    const action = input.actionId ? schema.actions[input.actionId] : undefined;
    if (input.actionId && !action) throw NotFound('Action not found in this version');
    const endpoint = action?.endpoint || input.endpoint;
    const fromValues = action ? requestFromAction(action, input.values) : { pathParams: {}, query: {}, body: {}, rawBody: undefined };
    const hasValuesBody = Object.keys(fromValues.body).length > 0;
    const req = {
      endpoint,
      pathParams: { ...fromValues.pathParams, ...(input.pathParams || {}) },
      query: { ...fromValues.query, ...(input.query || {}) },
      body: input.body !== undefined ? input.body : fromValues.rawBody !== undefined ? fromValues.rawBody : hasValuesBody ? fromValues.body : undefined,
      scenario: input.scenario,
    };
    const started = Date.now();
    const ctx = ctxOf(v, app.settings);
    const source = action?.kind === 'request' && ctx.model.endpoints.find((entry) => entry.key === endpoint);
    const selectedExample = source && savedResponse(source, input.values.savedExample);
    const savedExample = selectedExample && s.shareId ? { ...selectedExample, headers: {}, body: redact(selectedExample.body) } : selectedExample;
    const state = s.state as unknown as MockState;
    const out = source ? {
      state,
      result: { ...(savedExample || { status: 501, headers: {}, body: 'No saved response for this request.' }), endpoint, role: 'request', provenance: savedExample ? 'documented' : 'unknown', trace: [savedExample ? 'Replayed saved collection response' : 'No saved response'] },
    } : invoke(ctx, state, req);
    const log = { ts: new Date().toISOString(), actionId: input.actionId, endpoint: out.result.endpoint || endpoint, role: out.result.role, request: req, status: out.result.status, scenario: input.scenario || 'success', provenance: out.result.provenance, trace: out.result.trace, durationMs: Date.now() - started };
    if (source) {
      return { request: req, response: { status: out.result.status, headers: out.result.headers, body: out.result.body }, trace: out.result.trace, provenance: out.result.provenance, role: out.result.role, endpoint, actionId: input.actionId, durationMs: log.durationMs, loggedIn: false };
    }
    const logs = [...(Array.isArray(s.logs) ? (s.logs as unknown[]) : []), log].slice(-TESTAPP_LIMITS.logEntries);
    const saved = await prisma.testAppSession.updateMany({ where: { id: s.id, rev: s.rev }, data: { state: json(out.state), logs: json(logs), rev: { increment: 1 }, lastSeenAt: new Date(), expiresAt: new Date(Date.now() + TESTAPP_LIMITS.sessionTtlMs) } });
    if (!saved.count) throw Conflict('The session changed in another tab; retry the request.');
    return { request: req, response: { status: out.result.status, headers: out.result.headers, body: out.result.body }, trace: out.result.trace, provenance: out.result.provenance, role: out.result.role, endpoint: out.result.endpoint, actionId: input.actionId, durationMs: log.durationMs, loggedIn: !!(out.state as MockState).current };
  },

  async reset(userId: string, id: string, sessionId: string, seed?: number) {
    const { app, s } = await testAppService.session(userId, id, sessionId);
    return testAppService.resetSession(app, s, seed);
  },

  async resetSession(app: TestApp, s: TestAppSession, seed?: number) {
    const v = await prisma.testAppVersion.findUniqueOrThrow({ where: { id: s.versionId } });
    const nextSeed = seed ?? s.seed;
    await prisma.testAppSession.update({ where: { id: s.id }, data: { state: json(createInitialState(ctxOf(v, app.settings), nextSeed)), seed: nextSeed, logs: [], rev: { increment: 1 } } });
    return { ok: true, seed: nextSeed };
  },

  async logs(userId: string, id: string, sessionId: string) {
    const { s } = await testAppService.session(userId, id, sessionId);
    return s.logs || [];
  },

  async stateSummary(userId: string, id: string, sessionId: string) {
    const { s } = await testAppService.session(userId, id, sessionId);
    const st = s.state as unknown as MockState;
    return { rev: st.rev, seed: st.seed, loggedIn: !!st.current, tables: Object.fromEntries(Object.entries(st.tables).map(([k, v]) => [k, v.length])) };
  },

  /* ----------------------------- test runs ----------------------------- */

  async run(userId: string, id: string, opts: { mode?: 'mock' | 'real' | 'compare'; confirmUnsafe?: boolean; confirmProduction?: boolean } = {}) {
    const app = await access(userId, id, true);
    const v = await version(id, app.currentVersionId);
    const mode = opts.mode || 'mock';
    const bundle = bundleOf(v);
    let results: TestResult[];
    let extra: { hosts?: string[]; calls?: number } = {};
    if (mode === 'mock') {
      results = runMockTests(bundle, { seed: v.seed, customTests: settingsOf(app).customTests }).results;
    } else {
      assertRealEnabled(app);
      const real = await testAppService.runAgainstReal(userId, app, bundle, v.seed, mode, opts);
      results = real.results;
      extra = { hosts: real.hosts, calls: real.calls };
    }
    const count = (s: string) => results.filter((r) => r.status === s).length;
    const stats = { total: results.length, passed: count('passed'), failed: count('failed'), warnings: count('warning'), skipped: count('skipped') };
    const coverage = coverageOf(bundle, results);
    // regression: compare with the previous run of the same mode
    const prev = await prisma.testRun.findFirst({ where: { testAppId: id, mode }, orderBy: { createdAt: 'desc' } });
    const regression = prev ? compareRuns((prev.results || []) as unknown as TestResult[], results) : null;
    const row = await prisma.testRun.create({ data: { testAppId: id, versionId: v.id, mode, stats: json({ ...stats, regression: regression && { newFailures: regression.newFailures.length, fixed: regression.fixed.length } }), results: json(results), coverage: json({ ...coverage, regression, ...extra }), startedById: userId } });
    const old = await prisma.testRun.findMany({ where: { testAppId: id }, orderBy: { createdAt: 'desc' }, skip: TESTAPP_LIMITS.runsPerApp, select: { id: true } });
    if (old.length) await prisma.testRun.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
    return { id: row.id, createdAt: row.createdAt, version: v.version, mode, results, stats, coverage: { ...coverage, regression }, regression, ...extra };
  },

  /**
   * Calls the real backend with the collection's safe (GET/HEAD) requests that have no saved response yet and stores each good
   * JSON answer as an example on that request. The app is then regenerated, so it is built from real data instead of invented rows.
   */
  async captureExamples(userId: string, id: string) {
    const app = await access(userId, id, true);
    assertRealEnabled(app);
    const v = await version(id, app.currentVersionId);
    const bundle = bundleOf(v);
    const context = await loadRealContext(userId, app);
    const skipRole = ['auth.login', 'auth.logout', 'auth.refresh', 'auth.register', 'auth.otp'];
    const candidates = bundle.model.endpoints.filter((e) => isSafeMethod(e.method) && !e.examples.some((x) => x.code >= 200 && x.code < 300) && !['excluded', 'background'].includes(bundle.schema.dispositions[e.key]?.state) && !skipRole.includes(bundle.graph.roles[e.key]?.role));
    const started = Date.now();
    const saved: { endpoint: string; status: number }[] = [];
    const notSaved: { endpoint: string; reason: string }[] = [];
    let calls = 0;
    for (const e of candidates) {
      if (calls >= REAL_LIMITS.maxEndpointsPerRun || Date.now() - started > REAL_LIMITS.runBudgetMs) {
        notSaved.push({ endpoint: e.key, reason: 'Limit reached (40 requests or 2 minutes). Run it again for the rest.' });
        continue;
      }
      calls++;
      const out = await executeReal({ userId, app, endpoint: e, context });
      if (out.kind !== 'ok') {
        notSaved.push({ endpoint: e.key, reason: out.reason });
        continue;
      }
      if (out.status < 200 || out.status >= 300) {
        notSaved.push({ endpoint: e.key, reason: `The backend answered ${out.status}, so nothing was saved.` });
        continue;
      }
      if (!isObj(out.body) && !Array.isArray(out.body)) {
        notSaved.push({ endpoint: e.key, reason: 'The answer was not JSON.' });
        continue;
      }
      const text = JSON.stringify(redactSecrets(out.body));
      if (text.length > 200_000) {
        notSaved.push({ endpoint: e.key, reason: 'The answer is larger than 200 KB.' });
        continue;
      }
      const sortOrder = await prisma.example.count({ where: { requestId: e.id } });
      await prisma.example.create({ data: { requestId: e.id, name: 'Real response (captured)', code: out.status, status: 'OK', headers: json(Object.entries(out.headers).map(([key, value]) => ({ key, value }))), body: text, language: 'json', sortOrder } });
      saved.push({ endpoint: e.key, status: out.status });
    }
    let regenerated = false;
    if (saved.length) {
      await testAppService.regenerate(userId, id, { preview: false });
      regenerated = true;
    }
    return { saved, notSaved, regenerated, tried: calls, candidates: candidates.length };
  },

  /** Real / comparison runs: only documented-safe calls by default, bounded in count and time. */
  async runAgainstReal(userId: string, app: TestApp, bundle: Bundle, seed: number, mode: 'real' | 'compare', opts: { confirmUnsafe?: boolean; confirmProduction?: boolean }) {
    const context = await loadRealContext(userId, app);
    const probe = mode === 'compare' ? createMockProbe(bundle, seed) : null;
    const results: TestResult[] = [];
    const hosts = new Set<string>();
    const started = Date.now();
    let calls = 0;
    const add = (r: Omit<TestResult, 'id' | 'mode'>) => results.push({ id: `T${String(results.length + 1).padStart(3, '0')}`, mode, ...r });
    const candidates = bundle.model.endpoints.filter((e) => !['excluded', 'background'].includes(bundle.schema.dispositions[e.key]?.state) && !['auth.login', 'auth.logout', 'auth.refresh'].includes(bundle.graph.roles[e.key]?.role));
    for (const e of candidates) {
      const documented = [...new Set(e.examples.map((x) => x.code))];
      const actionId = Object.values(bundle.schema.actions).find((a) => a.endpoint === e.key)?.id;
      const base = { endpoint: e.key, action: actionId };
      if (!e.examples.some((x) => x.code >= 200 && x.code < 300)) continue; // nothing documented to verify
      if (calls >= REAL_LIMITS.maxEndpointsPerRun || Date.now() - started > REAL_LIMITS.runBudgetMs) {
        add({ ...base, name: `${e.key} against the real API`, type: 'contract', status: 'skipped', expected: 'a real call', actual: 'not run', certainty: 'inferred', error: 'Run limit reached (40 endpoints or 2 minutes per run). Run again for the rest.' });
        continue;
      }
      if (!isSafeMethod(e.method) && !opts.confirmUnsafe) {
        add({ ...base, name: `${e.key} against the real API`, type: 'contract', status: 'skipped', expected: 'a real call', actual: 'not run', certainty: 'inferred', error: `${e.method} changes data and was not confirmed for this run.` });
        continue;
      }
      calls++;
      const out = await executeReal({ userId, app, endpoint: e, confirmUnsafe: opts.confirmUnsafe, confirmProduction: opts.confirmProduction, context });
      if (out.kind !== 'ok') {
        add({ ...base, name: `${e.key} against the real API`, type: 'contract', status: out.kind === 'error' ? 'failed' : 'skipped', expected: 'a real response', actual: out.kind, certainty: 'verified', error: out.reason });
        continue;
      }
      try {
        hosts.add(new URL(out.url).host);
      } catch {
        /* ignore */
      }
      const contract = bundle.contract.endpoints[e.key];
      if (probe) {
        const mock = probe(e.key);
        const cmp = compareResponses({ mock: { status: mock.status, body: mock.body }, real: { status: out.status, body: out.body }, documentedCodes: documented, contract });
        add({ ...base, name: `${e.key}: mock vs real`, type: 'contract', status: cmp.status, expected: cmp.expected, actual: cmp.actual, certainty: cmp.certainty, error: cmp.error, evidence: { request: { url: out.url }, response: { mockStatus: mock.status, realStatus: out.status, differences: cmp.diffs.slice(0, 30) } } });
      } else {
        const schema = contract?.responses[String(out.status)]?.schema;
        const issues = schema ? validateAgainst(schema, out.body) : [];
        const statusOk = documented.includes(out.status);
        add({
          ...base,
          name: `${e.key} matches the contract (real)`,
          type: 'contract',
          status: !statusOk ? 'failed' : issues.length ? 'warning' : 'passed',
          expected: `status in [${documented.join(', ')}] and the example structure`,
          actual: `status ${out.status}${issues.length ? `; ${issues.length} schema note(s)` : ''} in ${out.ms} ms`,
          certainty: !statusOk ? 'verified' : issues.length ? 'inferred' : 'verified',
          error: [...(statusOk ? [] : [`Real status ${out.status} is not among the documented statuses`]), ...issues.slice(0, 5).map((i) => `${i.path}: ${i.message}`)].join('; ') || undefined,
          evidence: { request: { url: out.url }, response: { status: out.status, headers: out.headers, body: out.body } },
        });
      }
    }
    return { results, hosts: [...hosts], calls };
  },

  /** One action against the real backend from the Preview (same guards as test runs). */
  async realInvoke(userId: string, id: string, input: { actionId: string; values: Record<string, unknown>; confirmUnsafe?: boolean; confirmProduction?: boolean }) {
    const app = await access(userId, id, true);
    assertRealEnabled(app);
    const v = await version(id, app.currentVersionId);
    const schema = v.schema as unknown as Bundle['schema'];
    const action = schema.actions[input.actionId];
    if (!action) throw NotFound('Action not found in this version');
    const endpoint = (v.model as unknown as Bundle['model']).endpoints.find((e) => e.key === action.endpoint);
    if (!endpoint) throw NotFound('Endpoint not found');
    const req = requestFromAction(action, input.values);
    const started = Date.now();
    const out = await executeReal({ userId, app, endpoint, values: { pathParams: req.pathParams, query: req.query, queryEntries: action.kind === 'request' ? req.queryEntries : undefined, body: req.rawBody ?? (Object.keys(req.body).length ? req.body : undefined), headers: req.headers, rawBody: req.rawBody !== undefined, form: action.kind === 'request' ? req.body : undefined }, confirmUnsafe: input.confirmUnsafe, confirmProduction: input.confirmProduction });
    if (out.kind !== 'ok') {
      if (out.kind === 'blocked') throw Forbidden(out.reason);
      throw BadRequest(out.reason);
    }
    const response = { status: out.status, headers: out.headers, body: out.body };
    const expected = action.kind === 'request' ? savedResponse(endpoint, input.values.savedExample) : undefined;
    const comparison = expected ? compareResponses({ mock: expected, real: response, documentedCodes: [expected.status], contract: bundleOf(v).contract.endpoints[endpoint.key] }) : undefined;
    return { request: { endpoint: endpoint.key, url: out.url, pathParams: req.pathParams, query: req.query, body: req.rawBody ?? req.body }, response, comparison, trace: ['sent to the REAL backend (allowlisted host)'], provenance: 'real', role: undefined, endpoint: endpoint.key, actionId: input.actionId, durationMs: Date.now() - started, loggedIn: false };
  },

  async runs(userId: string, id: string) {
    await access(userId, id);
    return prisma.testRun.findMany({ where: { testAppId: id }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, mode: true, stats: true, versionId: true, createdAt: true } });
  },

  async getRun(userId: string, id: string, runId: string) {
    await access(userId, id);
    const r = await prisma.testRun.findUnique({ where: { id: runId } });
    if (!r || r.testAppId !== id) throw NotFound('Run not found');
    const v = await prisma.testAppVersion.findUnique({ where: { id: r.versionId }, select: { version: true, sourceHash: true, contractVersion: true, ruleSetVersion: true, seed: true } });
    return { ...r, versionInfo: v };
  },

  async reportMarkdown(userId: string, id: string, runId: string) {
    const r = await testAppService.getRun(userId, id, runId);
    const app = await prisma.testApp.findUniqueOrThrow({ where: { id } });
    const stats = (r.stats || {}) as Record<string, number>;
    const results = (r.results || []) as any[];
    const esc = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    return [
      `# Test report — ${app.name}`,
      '',
      `- Run: ${r.id} (${r.mode}) at ${r.createdAt.toISOString()}`,
      `- Version: v${r.versionInfo?.version} · collection hash \`${r.versionInfo?.sourceHash?.slice(0, 12)}\` · contract \`${r.versionInfo?.contractVersion}\` · rules \`${r.versionInfo?.ruleSetVersion}\` · seed ${r.versionInfo?.seed}`,
      `- Result: ${stats.passed} passed, ${stats.failed} failed, ${stats.warnings} warnings, ${stats.skipped} skipped`,
      '',
      '> Mock-mode results verify the generated contract and mapping. Findings marked "inferred" come from example-derived schemas, not from a verified backend.',
      '',
      '| ID | Status | Type | Name | Endpoint | Expected | Actual | Certainty | Notes |',
      '|---|---|---|---|---|---|---|---|---|',
      ...results.map((t) => `| ${t.id} | ${t.status} | ${t.type} | ${esc(t.name)} | ${esc(t.endpoint || t.screen || '')} | ${esc(t.expected)} | ${esc(t.actual)} | ${t.certainty} | ${esc(t.error)} |`),
    ].join('\n');
  },

  /** Collection ↔ design report: every endpoint, where the app uses it, and what the latest tests found. Pass a draft design to check it before saving. */
  async report(userId: string, id: string, draft?: Customization | null) {
    const app = await access(userId, id);
    const v = await version(id, app.currentVersionId);
    const schema = withDesign(v.schema as any, v.model);
    const saved = (settingsOf(app) as { design?: Customization }).design ?? null;
    const latest = await prisma.testRun.findFirst({ where: { testAppId: id }, orderBy: { createdAt: 'desc' }, select: { results: true, createdAt: true, mode: true } });
    // no saved run yet: run the (fast, deterministic) mock tests now so every endpoint still shows what the tests say
    const fresh = latest?.results ? null : runMockTests(bundleOf(v), { seed: v.seed }).results;
    const out = buildReport({ model: v.model as any, schema, customization: (draft === undefined ? saved : draft) as any, results: (latest?.results || fresh || null) as any });
    return { ...out, basedOn: draft === undefined ? 'saved design' : 'unsaved draft', lastRun: latest ? { at: latest.createdAt, mode: latest.mode } : fresh ? { at: new Date(), mode: 'mock (run just now)' } : null };
  },

  async coverage(userId: string, id: string) {
    const app = await access(userId, id);
    const v = await version(id, app.currentVersionId);
    const out = runMockTests(bundleOf(v), { seed: v.seed });
    return out.coverage;
  },
};

export async function pruneTestAppSessions() {
  await prisma.testAppSession.deleteMany({ where: { expiresAt: { lt: new Date() } } });
}
