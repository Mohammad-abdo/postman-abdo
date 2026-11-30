/**
 * V1 -> V2 Migration Adapter & Compatibility Reader.
 * Converts V1 Customization (or null) into AppDefinitionV2 in memory without
 * mutating or losing V1 data. Unsupported sections fall back to LegacySection.
 */
import { guessCardRoles, mergeRoles, type RoleField } from './roles';
import type { Customization } from '../design/customize';
import {
  AppDefinitionV2,
  ComponentNode,
  DataSourceDef,
  ScreenDef,
  VisibilityRule,
  appDefinitionV2Schema,
} from './definition';

type V1Section = NonNullable<Customization['home']>[number];

const LIST_SECTION_TYPES = new Set(['auto', 'hero', 'chips', 'grid', 'rail', 'list', 'feed']);

function mapVisibility(sec: V1Section): VisibilityRule | undefined {
  if (sec.showIf) {
    return { type: 'rule', rule: sec.showIf };
  }
  if (sec.showExpr) {
    return { type: 'expr', expr: sec.showExpr };
  }
  if (sec.visibility === 'signedIn' || sec.visibility === 'guest') {
    return { type: sec.visibility };
  }
  return undefined;
}

/**
 * Settings that decide WHO sees a section (A/B bucket, device class, hidden). The native Container/Repeater node has no
 * equivalent, so converting would show the section to everyone. Such sections stay `LegacySection`, which renders through the
 * V1 section renderer and keeps the exact V1 behaviour.
 */
export const keepsAudienceRules = (sec: V1Section): boolean =>
  Boolean(sec.variant) || (!!sec.device && sec.device !== 'all') || sec.hidden === true;

export type FieldsFor = (sec: V1Section) => RoleField[] | undefined;

function sectionToNode(sec: V1Section, dataSources: Record<string, DataSourceDef>, fieldsFor?: FieldsFor): ComponentNode {
  const visibility = mapVisibility(sec);
  // Roles: what the person set wins; missing ones are guessed from the API's real fields (only when the catalog is known).
  const roles = mergeRoles(sec.roles as Record<string, string | undefined> | undefined, guessCardRoles(fieldsFor?.(sec)));

  if (LIST_SECTION_TYPES.has(sec.type) && sec.action && !keepsAudienceRules(sec)) {
    const dsId = `ds.${sec.id}`;
    dataSources[dsId] = {
      actionId: sec.action,
      ...(sec.dataPath ? { path: sec.dataPath } : {}),
      ...(sec.values ? { params: sec.values } : {}),
      ...(sec.where ? { where: sec.where } : {}),
      ...(sec.sort ? { sort: sec.sort } : {}),
      ...(sec.limit ? { limit: sec.limit } : {}),
    };

    const cardChildren: ComponentNode[] = [];
    const hidden = new Set(sec.look?.hide || []);

    if (!hidden.has('image')) {
      cardChildren.push({
        id: `${sec.id}.image`,
        type: 'Image',
        props: { alt: sec.title || 'Item' },
        // Chip lists show small icons, not full-width pictures.
        ...(sec.type === 'chips' ? { layout: { width: 64 } } : {}),
        style: { aspectRatio: 1, objectFit: sec.look?.fit || 'cover', borderRadius: sec.type === 'chips' ? 16 : 8 },
        bindings: {
          src: { scope: 'item', path: [roles.image || 'image'] },
        },
      });
    }

    if (!hidden.has('title')) {
      cardChildren.push({
        id: `${sec.id}.title`,
        type: 'Text',
        props: { text: sec.title || 'Title', variant: 'title' },
        style: { fontSize: 14, fontWeight: 'semibold' },
        bindings: {
          text: { scope: 'item', path: [roles.title || 'name'] },
        },
      });
    }

    if (roles.price && !hidden.has('price')) {
      cardChildren.push({
        id: `${sec.id}.price`,
        type: 'Text',
        props: { text: '', variant: 'caption' },
        style: { fontSize: 13 },
        bindings: {
          text: { scope: 'item', path: [roles.price], transform: 'currency' },
        },
      });
    }

    const repeaterLayout =
      sec.type === 'rail' || sec.type === 'chips' || sec.look?.layout === 'scroll'
        ? 'scroll'
        : sec.type === 'grid' || sec.look?.layout === 'grid'
          ? 'grid'
          : 'stack';

    const containerChildren: ComponentNode[] = [];
    if (sec.title && !sec.style?.hideTitle) {
      containerChildren.push({
        id: `${sec.id}.heading`,
        type: 'Text',
        props: { text: sec.title, variant: 'heading' },
        style: { fontSize: sec.style?.titleSize || 18, fontWeight: 'bold' },
      });
    }

    containerChildren.push({
      id: `${sec.id}.repeater`,
      type: 'Repeater',
      props: {
        source: dsId,
        layout: repeaterLayout,
        columns: sec.columns || sec.look?.columns || (repeaterLayout === 'grid' ? 2 : 1),
        card: sec.card || 'product',
      },
      layout: {
        direction: repeaterLayout === 'scroll' ? 'row' : 'column',
        gap: sec.look?.gap ?? 10,
      },
      children: [
        {
          id: `${sec.id}.card`,
          type: 'Container',
          layout: { direction: 'column', gap: 6, align: 'stretch' },
          style: { borderRadius: 12, padding: 10 },
          children: cardChildren,
        },
      ],
    });

    return {
      id: sec.id,
      type: 'Container',
      props: { migratedFrom: sec.type },
      layout: { direction: 'column', gap: 8, align: 'stretch' },
      ...(visibility ? { visibility } : {}),
      children: containerChildren,
    };
  }

  return {
    id: sec.id,
    type: 'LegacySection',
    props: { section: sec },
    ...(visibility ? { visibility } : {}),
  };
}

export function v1ToV2(
  v1: Customization | null | undefined,
  options: { sourceVersionId?: string; revision?: number; direction?: 'ltr' | 'rtl'; fieldsFor?: FieldsFor } = {}
): AppDefinitionV2 {
  const dataSources: Record<string, DataSourceDef> = {};
  const homeSections = v1?.home || [];

  const homeScreen: ScreenDef = {
    id: 'home',
    title: 'Home',
    icon: 'home',
    kind: 'home',
    params: {},
    root: {
      id: 'home.root',
      type: 'Container',
      layout: { direction: 'column', gap: 12, align: 'stretch' },
      children: homeSections.map((sec) => sectionToNode(sec, dataSources, options.fieldsFor)),
    },
  };

  const extraScreens: ScreenDef[] = (v1?.pages || []).map((p) => ({
    id: p.id,
    title: p.title,
    icon: p.icon,
    kind: 'page',
    params: {},
    ...(p.background ? { background: p.background } : {}),
    ...(p.hideHeader !== undefined ? { hideHeader: p.hideHeader } : {}),
    root: {
      id: `${p.id}.root`,
      type: 'Container',
      layout: { direction: 'column', gap: 12, align: 'stretch' },
      children: p.sections.map((sec) => sectionToNode(sec, dataSources, options.fieldsFor)),
    },
  }));

  // Entity overrides (card roles, hidden fields, field labels) and action-button overrides have no V2 node. They travel in the
  // definition's existing `legacyRaw` record and the runtime applies them exactly as it does for a V1 customization.
  const legacyRaw: Record<string, unknown> = {
    ...(v1?.entities && Object.keys(v1.entities).length ? { entities: v1.entities } : {}),
    ...(v1?.ctas && Object.keys(v1.ctas).length ? { ctas: v1.ctas } : {}),
  };

  const def: AppDefinitionV2 = {
    v: 2,
    sourceVersionId: options.sourceVersionId || 'v1-migrated',
    revision: options.revision ?? 0,
    entryScreen: 'home',
    theme: {
      direction: v1?.dir || options.direction || 'ltr',
      ...(v1?.theme || {}),
    },
    // Same seed as the studio's frontend migration, so both runtimes produce the same definition from the same V1 input.
    tokens: {
      'color.primary': v1?.theme?.primary || '#1E40AF',
      'color.accent': v1?.theme?.accent || '#0EA5E9',
      'color.background': v1?.theme?.background || '#F5F6F8',
      'color.surface': v1?.theme?.surface || '#FFFFFF',
      'color.text': v1?.theme?.text || '#111827',
      'radius.card': v1?.theme?.radius ?? 12,
      'spacing.md': 12,
    },
    ...(v1?.brand ? { brand: v1.brand } : {}),
    ...(v1?.splash ? { splash: v1.splash } : {}),
    ...(v1?.login ? { login: v1.login } : {}),
    ...(v1?.device ? { device: v1.device } : {}),
    ...(v1?.ab ? { ab: v1.ab } : {}),
    ...(v1?.css ? { css: v1.css } : {}),
    ...(Object.keys(legacyRaw).length ? { legacyRaw } : {}),
    dataSources,
    state: {},
    workflows: {},
    reusableComponents: {},
    ...(v1?.tabs ? { tabs: v1.tabs } : {}),
    screens: [homeScreen, ...extraScreens],
  };

  return appDefinitionV2Schema.parse(def);
}

export function readAppDefinition(
  raw: unknown,
  options: { sourceVersionId?: string; direction?: 'ltr' | 'rtl'; fieldsFor?: FieldsFor } = {}
): { ok: true; definition: AppDefinitionV2; sourceVersion: 'empty' | 'v1' | 'v2' } | { ok: false; error: string } {
  if (raw == null) {
    return {
      ok: true,
      definition: v1ToV2(null, options),
      sourceVersion: 'empty',
    };
  }
  // Card-components customization: also `v: 2`, but V1-shaped (home/pages/components.cards) with no `screens`.
  if (typeof raw === 'object' && raw !== null && (raw as { v?: unknown }).v === 2 && !Array.isArray((raw as { screens?: unknown }).screens)) {
    const legacy = raw as Customization & { components?: { cards?: { screen: string; section: string; root: ComponentNode }[] } };
    const def = v1ToV2(legacy, options);
    for (const card of legacy.components?.cards || []) {
      const screen = def.screens.find((sc) => sc.id === card.screen);
      const title = screen && findById(screen.root, `${card.section}.title`);
      const text = card.root && findTitleText(card.root);
      if (title && text !== undefined) {
        title.props = { ...(title.props || {}), text };
        if (title.bindings) {
          delete title.bindings.text;
          if (!Object.keys(title.bindings).length) delete title.bindings;
        }
      }
    }
    return { ok: true, definition: def, sourceVersion: 'v1' };
  }
  if (typeof raw === 'object' && raw !== null && (raw as { v?: unknown }).v === 2) {
    const parsed = appDefinitionV2Schema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message || 'Invalid V2 definition' };
    }
    return { ok: true, definition: parsed.data, sourceVersion: 'v2' };
  }
  return {
    ok: true,
    definition: v1ToV2(raw as Customization, options),
    sourceVersion: 'v1',
  };
}

function findById(node: ComponentNode, id: string): ComponentNode | undefined {
  if (node.id === id) return node;
  for (const child of [...(node.children || []), ...Object.values(node.slots || {}).flat()]) {
    const hit = findById(child, id);
    if (hit) return hit;
  }
  return undefined;
}

/** The static title text a card-components `Text` with slot "title" carries. */
function findTitleText(node: unknown): string | undefined {
  const n = node as { type?: string; slot?: string; props?: { text?: unknown }; children?: unknown[] };
  if (n?.type === 'Text' && n.slot === 'title') return typeof n.props?.text === 'string' ? n.props.text : undefined;
  for (const child of n?.children || []) {
    const t = findTitleText(child);
    if (t !== undefined) return t;
  }
  return undefined;
}
