/**
 * App Definition V2 Schema — Versioned, recursive component-tree contract.
 * Separates component props, layout, style (with design tokens), data bindings,
 * actions, conditional visibility, and extension slots.
 */
import { z } from 'zod';
import { FONTS } from '../design/look';
import { STYLES } from '../design/customize';
import {
  SAFE_TRANSFORMS,
  V2_LIMITS,
  hexColor,
  httpsUrl,
  safeCss,
  safeIcon,
  shortText,
  stableId,
} from './limits';

export const COMPONENT_TYPES = [
  'Container',
  'Text',
  'Image',
  'Button',
  'Repeater',
  'Input',
  'Icon',
  'Divider',
  'Badge',
  'Instance',
  'LegacySection',
] as const;
export type ComponentType = (typeof COMPONENT_TYPES)[number];

const tokenRef = z.object({ token: shortText(80) }).strict();
const colorOrToken = z.union([hexColor, tokenRef]);
const numberOrToken = z.union([z.number().min(-1000).max(5000), tokenRef]);
const stringOrToken = z.union([shortText(120), tokenRef]);

export const layoutSchema = z
  .object({
    direction: z.enum(['row', 'column']),
    gap: z.number().min(0).max(64),
    align: z.enum(['start', 'center', 'end', 'stretch']),
    justify: z.enum(['start', 'center', 'end', 'between', 'around']),
    wrap: z.boolean(),
    width: z.union([z.number().min(0).max(2000), z.enum(['auto', 'fill']), shortText(20)]),
    height: z.union([z.number().min(0).max(2000), z.enum(['auto', 'fill']), shortText(20)]),
    minWidth: z.number().min(0).max(2000),
    maxWidth: z.number().min(0).max(2000),
    maxHeight: z.number().min(0).max(2000),
    columns: z.number().int().min(1).max(4),
    flex: z.number().min(0).max(12),
    scroll: z.enum(['none', 'vertical', 'horizontal']),
  })
  .partial()
  .strict();
export type ComponentLayout = z.infer<typeof layoutSchema>;

export const styleSchema = z
  .object({
    background: colorOrToken,
    background2: colorOrToken,
    color: colorOrToken,
    borderColor: colorOrToken,
    borderWidth: z.number().min(0).max(16),
    borderRadius: numberOrToken,
    padding: numberOrToken,
    paddingX: numberOrToken,
    paddingY: numberOrToken,
    marginTop: numberOrToken,
    marginBottom: numberOrToken,
    opacity: z.number().min(0).max(1),
    shadow: z.enum(['none', 'sm', 'md', 'lg']),
    fontSize: numberOrToken,
    fontWeight: z.enum(['normal', 'medium', 'semibold', 'bold']),
    lineHeight: z.number().min(0.8).max(3),
    textAlign: z.enum(['start', 'center', 'end']),
    fontFamily: stringOrToken,
    aspectRatio: z.number().min(0.2).max(5),
    objectFit: z.enum(['cover', 'contain']),
    minHeight: z.number().min(0).max(1200),
    hidden: z.boolean(),
  })
  .partial()
  .strict();
export type ComponentStyle = z.infer<typeof styleSchema>;

export const bindingRefSchema = z
  .object({
    scope: z.enum(['item', 'dataSource', 'param', 'state', 'form', 'const']),
    source: stableId.optional(),
    path: z.array(shortText(80)).max(8).optional(),
    value: z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]).optional(),
    transform: z.enum(SAFE_TRANSFORMS).optional(),
  })
  .strict();
export type BindingRef = z.infer<typeof bindingRefSchema>;

export const actionTriggerSchema = z
  .object({
    type: z.enum(['navigate', 'invoke', 'setState', 'workflow', 'openUrl', 'refresh']),
    target: stableId.optional(),
    workflowId: stableId.optional(),
    actionId: stableId.optional(),
    stateKey: shortText(80).optional(),
    value: z.union([z.string().max(500), z.number(), z.boolean(), z.null()]).optional(),
    params: z.record(shortText(60), z.union([shortText(200), bindingRefSchema])).optional(),
    url: httpsUrl.optional(),
  })
  .strict();
export type ActionTrigger = z.infer<typeof actionTriggerSchema>;

export const visibilitySchema = z
  .object({
    type: z.enum(['always', 'signedIn', 'guest', 'rule', 'expr']),
    rule: z
      .object({
        field: shortText(80),
        op: z.enum(['eq', 'neq', 'contains', 'gt', 'lt', 'empty', 'notEmpty']),
        value: shortText(100).optional(),
      })
      .strict()
      .optional(),
    expr: shortText(300).optional(),
  })
  .strict();
export type VisibilityRule = z.infer<typeof visibilitySchema>;

const variantOverrideSchema = z
  .object({
    props: z.record(shortText(60), z.unknown()).optional(),
    layout: layoutSchema.optional(),
    style: styleSchema.optional(),
  })
  .strict();

export interface ComponentNode {
  id: string;
  type: ComponentType;
  props?: Record<string, unknown>;
  layout?: ComponentLayout;
  style?: ComponentStyle;
  bindings?: Record<string, BindingRef>;
  actions?: Record<string, ActionTrigger[]>;
  visibility?: VisibilityRule;
  variants?: Record<string, z.infer<typeof variantOverrideSchema>>;
  responsive?: {
    phone?: z.infer<typeof variantOverrideSchema>;
    wide?: z.infer<typeof variantOverrideSchema>;
  };
  slots?: Record<string, ComponentNode[]>;
  children?: ComponentNode[];
}

export const componentNodeSchema: z.ZodType<ComponentNode> = z.lazy(() =>
  z
    .object({
      id: stableId,
      type: z.enum(COMPONENT_TYPES),
      props: z.record(shortText(60), z.unknown()).optional(),
      layout: layoutSchema.optional(),
      style: styleSchema.optional(),
      bindings: z.record(shortText(60), bindingRefSchema).optional(),
      actions: z.record(shortText(40), z.array(actionTriggerSchema).max(10)).optional(),
      visibility: visibilitySchema.optional(),
      variants: z.record(shortText(40), variantOverrideSchema).optional(),
      responsive: z
        .object({
          phone: variantOverrideSchema.optional(),
          wide: variantOverrideSchema.optional(),
        })
        .strict()
        .optional(),
      slots: z.record(shortText(40), z.array(componentNodeSchema).max(40)).optional(),
      children: z.array(componentNodeSchema).max(100).optional(),
    })
    .strict()
);

export const dataSourceSchema = z
  .object({
    actionId: stableId,
    path: z.array(shortText(80)).max(8).optional(),
    params: z.record(shortText(60), shortText(200)).optional(),
    where: z
      .array(
        z
          .object({
            field: shortText(60),
            op: z.enum(['eq', 'neq', 'contains', 'gt', 'lt']),
            value: shortText(100),
          })
          .strict()
      )
      .max(5)
      .optional(),
    sort: z.object({ by: shortText(60), dir: z.enum(['asc', 'desc']) }).strict().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type DataSourceDef = z.infer<typeof dataSourceSchema>;

export const workflowSchema = z
  .object({
    trigger: z.enum(['manual', 'onLoad', 'onSubmit', 'onPress']),
    steps: z
      .array(
        z
          .object({
            id: stableId,
            kind: z.enum(['validate', 'invoke', 'setState', 'navigate', 'toast']),
            config: z.record(shortText(60), z.unknown()),
            onSuccess: stableId.optional(),
            onError: stableId.optional(),
          })
          .strict()
      )
      .max(20),
  })
  .strict();
export type WorkflowDef = z.infer<typeof workflowSchema>;

export const screenSchema = z
  .object({
    id: stableId,
    title: shortText(80),
    icon: safeIcon.optional(),
    kind: z.enum(['home', 'page', 'detail', 'form', 'login']).default('page'),
    params: z.record(shortText(60), z.enum(['string', 'number', 'boolean'])).default({}),
    background: hexColor.optional(),
    hideHeader: z.boolean().optional(),
    root: componentNodeSchema,
  })
  .strict();
export type ScreenDef = z.infer<typeof screenSchema>;

export const tabSchema = z
  .object({
    id: stableId,
    label: shortText(30),
    icon: safeIcon,
    screen: shortText(160),
    hidden: z.boolean().optional(),
    badge: z
      .object({
        mode: z.enum(['count', 'dot', 'text']),
        action: stableId.optional(),
        text: shortText(6).optional(),
        hideZero: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export function measureTree(
  node: ComponentNode,
  depth = 1,
  seenIds = new Set<string>()
): { maxDepth: number; count: number; duplicateId: string | null } {
  if (seenIds.has(node.id)) {
    return { maxDepth: depth, count: 1, duplicateId: node.id };
  }
  seenIds.add(node.id);
  let maxDepth = depth;
  let count = 1;
  const nested = [...(node.children || []), ...Object.values(node.slots || {}).flat()];
  for (const child of nested) {
    const sub = measureTree(child, depth + 1, seenIds);
    if (sub.duplicateId) return sub;
    if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth;
    count += sub.count;
  }
  return { maxDepth, count, duplicateId: null };
}

export const appDefinitionV2Schema = z
  .object({
    v: z.literal(2),
    sourceVersionId: shortText(160).default('unknown'),
    revision: z.number().int().min(0).default(0),
    entryScreen: stableId.default('home'),
    theme: z
      .object({
        direction: z.enum(['ltr', 'rtl']).default('ltr'),
        mode: z.enum(['light', 'dark']).optional(),
        primary: hexColor.optional(),
        accent: hexColor.optional(),
        background: hexColor.optional(),
        surface: hexColor.optional(),
        text: hexColor.optional(),
        muted: hexColor.optional(),
        radius: z.number().min(0).max(40).optional(),
        style: z.enum(STYLES).optional(),
        font: z.enum(FONTS).optional(),
        headingFont: z.enum(FONTS).optional(),
        density: z.enum(['compact', 'comfortable', 'spacious']).optional(),
        tabStyle: z.enum(['floating', 'docked', 'minimal']).optional(),
        headerStyle: z.enum(['large', 'centered', 'compact']).optional(),
        cardStyle: z.enum(['shadow', 'outline', 'flat', 'glass']).optional(),
        scale: z.number().min(0.8).max(1.3).optional(),
        transition: z.enum(['slide', 'fade', 'zoom', 'none']).optional(),
        buttonStyle: z.enum(['rounded', 'pill', 'square']).optional(),
        motion: z.enum(['none', 'subtle', 'lively']).optional(),
        pattern: z.enum(['none', 'dots', 'grid', 'waves']).optional(),
        gradient: z.enum(['none', 'soft', 'vivid']).optional(),
        iconStyle: z.enum(['filled', 'outlined', 'rounded', 'sharp', 'twotone']).optional(),
        template: shortText(60).optional(),
      })
      .strict()
      .default({ direction: 'ltr' }),
    tokens: z.record(shortText(80), z.union([hexColor, z.number(), shortText(120)])).default({}),
    brand: z
      .object({ name: shortText(60), tagline: shortText(120), icon: safeIcon, logo: z.union([httpsUrl, z.literal('')]) })
      .partial()
      .strict()
      .optional(),
    splash: z.object({ style: z.enum(['brand', 'gradient', 'minimal']), duration: z.number().int().min(0).max(4000) }).partial().strict().optional(),
    login: z
      .object({
        title: shortText(60),
        subtitle: shortText(120),
        hint: shortText(160),
        image: httpsUrl,
        style: z.enum(['split', 'plain', 'cover']),
        guest: z.boolean(),
      })
      .partial()
      .strict()
      .optional(),
    device: z
      .object({
        model: z.enum(['iphone16pm', 'iphone15', 'iphonese', 'pixel8', 'galaxy', 'fold', 'ipadmini', 'tablet', 'custom']),
        frame: hexColor,
        orientation: z.enum(['portrait', 'landscape']),
        cutout: z.enum(['auto', 'island', 'notch', 'punch', 'none']),
        frameless: z.boolean(),
        width: z.number().int().min(280).max(1400),
        height: z.number().int().min(400).max(1600),
      })
      .partial()
      .strict()
      .optional(),
    ab: z.object({ name: shortText(40), split: z.number().int().min(5).max(95) }).partial().strict().optional(),
    css: safeCss.optional(),
    dataSources: z.record(stableId, dataSourceSchema).default({}),
    state: z.record(shortText(60), z.object({ type: z.enum(['string', 'number', 'boolean', 'object', 'array']), initial: z.unknown() }).strict()).default({}),
    workflows: z.record(stableId, workflowSchema).default({}),
    reusableComponents: z
      .record(
        stableId,
        z.object({ name: shortText(80), root: componentNodeSchema, slots: z.array(shortText(40)).max(10).default([]) }).strict()
      )
      .default({}),
    tabs: z.array(tabSchema).max(V2_LIMITS.maxTabs).optional(),
    screens: z.array(screenSchema).min(1).max(V2_LIMITS.maxScreens),
    legacyRaw: z.record(shortText(60), z.unknown()).optional(),
  })
  .strict()
  .superRefine((def, ctx) => {
    if (Object.keys(def.dataSources).length > V2_LIMITS.maxDataSources) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `At most ${V2_LIMITS.maxDataSources} dataSources are allowed` });
    }
    if (Object.keys(def.workflows).length > V2_LIMITS.maxWorkflows) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `At most ${V2_LIMITS.maxWorkflows} workflows are allowed` });
    }
    const screenIds = new Set<string>();
    let totalComponents = 0;
    for (let i = 0; i < def.screens.length; i++) {
      const s = def.screens[i];
      if (screenIds.has(s.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['screens', i, 'id'], message: `Duplicate screen id: ${s.id}` });
      }
      screenIds.add(s.id);
      const stats = measureTree(s.root);
      if (stats.duplicateId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['screens', i, 'root'], message: `Duplicate component id "${stats.duplicateId}" in screen "${s.id}"` });
      }
      if (stats.maxDepth > V2_LIMITS.maxTreeDepth) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['screens', i, 'root'], message: `Tree depth ${stats.maxDepth} exceeds limit ${V2_LIMITS.maxTreeDepth}` });
      }
      if (stats.count > V2_LIMITS.maxComponentsPerScreen) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['screens', i, 'root'], message: `Screen "${s.id}" has ${stats.count} components (max ${V2_LIMITS.maxComponentsPerScreen})` });
      }
      totalComponents += stats.count;
    }
    if (!screenIds.has(def.entryScreen)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['entryScreen'], message: `entryScreen "${def.entryScreen}" does not exist` });
    }
    for (const [wid, wf] of Object.entries(def.workflows)) {
      const ids = new Set(wf.steps.map((st) => st.id));
      if (ids.size !== wf.steps.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['workflows', wid], message: `Workflow "${wid}" has duplicate step ids` });
      for (const st of wf.steps) {
        for (const link of [st.onSuccess, st.onError]) {
          if (link && !ids.has(link)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['workflows', wid], message: `Workflow "${wid}" step "${st.id}" points to missing step "${link}"` });
        }
      }
    }
    const instanceRefs = (node: ComponentNode): string[] => [
      ...(node.type === 'Instance' ? [String((node.props as { ref?: unknown } | undefined)?.ref ?? '')] : []),
      ...[...(node.children || []), ...Object.values(node.slots || {}).flat()].flatMap(instanceRefs),
    ];
    const graph = Object.fromEntries(Object.entries(def.reusableComponents).map(([id, r]) => [id, instanceRefs(r.root)]));
    const missing = new Set<string>();
    for (const refs of [...def.screens.map((sc) => instanceRefs(sc.root)), ...Object.values(graph)]) {
      for (const ref of refs) if (!def.reusableComponents[ref]) missing.add(ref);
    }
    for (const ref of missing) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `An Instance refers to unknown reusable component "${ref}"` });
    const visiting = new Set<string>();
    const done = new Set<string>();
    const cyclic = (id: string): boolean => {
      if (done.has(id)) return false;
      if (visiting.has(id)) return true;
      visiting.add(id);
      const loops = (graph[id] || []).some((r) => graph[r] && cyclic(r));
      visiting.delete(id);
      done.add(id);
      return loops;
    };
    for (const id of Object.keys(graph)) {
      if (cyclic(id)) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Reusable component "${id}" contains itself` }); break; }
    }
    const checkTriggers = (node: ComponentNode) => {
      for (const list of Object.values(node.actions || {})) {
        for (const t of list) {
          if (t.type === 'refresh' && t.target && !def.dataSources[t.target]) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Component "${node.id}" refreshes unknown data source "${t.target}"` });
          }
          if (t.type === 'workflow' && (!t.workflowId || !def.workflows[t.workflowId])) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Component "${node.id}" runs unknown workflow "${t.workflowId ?? ''}"` });
          }
        }
      }
      for (const child of [...(node.children || []), ...Object.values(node.slots || {}).flat()]) checkTriggers(child);
    };
    for (const sc of def.screens) checkTriggers(sc.root);
    if (totalComponents > V2_LIMITS.maxTotalComponents) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Total components ${totalComponents} exceeds limit ${V2_LIMITS.maxTotalComponents}` });
    }
    if (Buffer.byteLength(JSON.stringify(def)) > V2_LIMITS.maxBytes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Definition exceeds ${V2_LIMITS.maxBytes / 1024} KB` });
    }
  });

export type AppDefinitionV2 = z.infer<typeof appDefinitionV2Schema>;

/** Two stored formats share `v: 2`: the card-components customization and the full definition. Only the full definition has `screens`. */
export function isAppDefinitionV2(raw: unknown): raw is AppDefinitionV2 {
  return typeof raw === 'object' && raw !== null && (raw as { v?: unknown }).v === 2 && Array.isArray((raw as { screens?: unknown }).screens);
}
