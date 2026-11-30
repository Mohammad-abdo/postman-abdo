/**
 * Unified Command Engine for App Studio V2.
 * Both manual visual editor actions and AI tool calls execute through the same
 * atomic, revision-checked, undo-capable command batch processor.
 */
import { z } from 'zod';
import {
  AppDefinitionV2,
  ComponentNode,
  actionTriggerSchema,
  appDefinitionV2Schema,
  bindingRefSchema,
  componentNodeSchema,
  layoutSchema,
  styleSchema,
  visibilitySchema,
} from './definition';
import { V2_LIMITS, shortText, stableId } from './limits';
import { validateComponentAgainstRegistry } from './registry';

const addComponentCmd = z
  .object({
    type: z.literal('addComponent'),
    screenId: stableId,
    parentId: stableId,
    index: z.number().int().min(0).optional(),
    component: componentNodeSchema,
  })
  .strict();

const updateComponentCmd = z
  .object({
    type: z.literal('updateComponent'),
    screenId: stableId,
    componentId: stableId,
    patch: z
      .object({
        props: z.record(shortText(60), z.unknown()).optional(),
        layout: layoutSchema.optional(),
        style: styleSchema.optional(),
        bindings: z.record(shortText(60), bindingRefSchema.nullable()).optional(),
        actions: z.record(shortText(40), z.array(actionTriggerSchema).max(10).nullable()).optional(),
        visibility: visibilitySchema.nullable().optional(),
      })
      .strict(),
  })
  .strict();

const removeComponentCmd = z
  .object({
    type: z.literal('removeComponent'),
    screenId: stableId,
    componentId: stableId,
  })
  .strict();

const moveComponentCmd = z
  .object({
    type: z.literal('moveComponent'),
    screenId: stableId,
    componentId: stableId,
    targetParentId: stableId,
    index: z.number().int().min(0).optional(),
  })
  .strict();

const duplicateComponentCmd = z
  .object({
    type: z.literal('duplicateComponent'),
    screenId: stableId,
    componentId: stableId,
    newIdPrefix: stableId.optional(),
  })
  .strict();

const bindDataCmd = z
  .object({
    type: z.literal('bindData'),
    screenId: stableId,
    componentId: stableId,
    prop: shortText(60),
    binding: bindingRefSchema.nullable(),
  })
  .strict();

const defineReusableCmd = z
  .object({
    type: z.literal('defineReusable'),
    screenId: stableId,
    reusableId: stableId,
    name: shortText(80),
    /** Copies this component (and its subtree) into the library. */
    componentId: stableId.optional(),
    /** Used by Undo to restore a removed reusable component exactly. */
    root: componentNodeSchema.optional(),
  })
  .strict();

const removeReusableCmd = z
  .object({
    type: z.literal('removeReusable'),
    screenId: stableId,
    reusableId: stableId,
  })
  .strict();

export const studioCommandSchema = z.discriminatedUnion('type', [
  addComponentCmd,
  updateComponentCmd,
  removeComponentCmd,
  moveComponentCmd,
  duplicateComponentCmd,
  bindDataCmd,
  defineReusableCmd,
  removeReusableCmd,
]);
export type StudioCommand = z.infer<typeof studioCommandSchema>;

export const commandBatchSchema = z.array(studioCommandSchema).min(1).max(V2_LIMITS.maxCommandsPerBatch);

export interface CommandResult {
  ok: true;
  definition: AppDefinitionV2;
  inverseBatch: StudioCommand[];
  changes: string[];
}

export interface CommandFailure {
  ok: false;
  code: 'REVISION_CONFLICT' | 'INVALID_BATCH' | 'COMMAND_FAILED' | 'VALIDATION_FAILED';
  error: string;
  failedIndex?: number;
}

interface NodeLocation {
  node: ComponentNode;
  parent: ComponentNode | null;
  index: number;
}

function findNode(root: ComponentNode, id: string, parent: ComponentNode | null = null, index = 0): NodeLocation | null {
  if (root.id === id) return { node: root, parent, index };
  const children = root.children || [];
  for (let i = 0; i < children.length; i++) {
    const found = findNode(children[i], id, root, i);
    if (found) return found;
  }
  return null;
}

function collectIds(node: ComponentNode, out = new Set<string>()): Set<string> {
  out.add(node.id);
  for (const child of node.children || []) collectIds(child, out);
  return out;
}

function usesInstance(node: ComponentNode, reusableId: string): boolean {
  if (node.type === 'Instance' && (node.props as { ref?: unknown } | undefined)?.ref === reusableId) return true;
  return [...(node.children || []), ...Object.values(node.slots || {}).flat()].some((c) => usesInstance(c, reusableId));
}

function isDescendant(root: ComponentNode, targetId: string): boolean {
  if (root.id === targetId) return true;
  return (root.children || []).some((c) => isDescendant(c, targetId));
}

function cloneWithFreshIds(node: ComponentNode, usedIds: Set<string>, prefix?: string): ComponentNode {
  let candidate = prefix ? `${prefix}` : `${node.id}-copy`;
  let n = 1;
  while (usedIds.has(candidate)) {
    n++;
    candidate = prefix ? `${prefix}-${n}` : `${node.id}-copy-${n}`;
  }
  usedIds.add(candidate);
  const copy: ComponentNode = {
    ...structuredClone(node),
    id: candidate,
  };
  if (copy.children?.length) {
    copy.children = copy.children.map((c) => cloneWithFreshIds(c, usedIds));
  }
  return copy;
}

function applySingle(
  def: AppDefinitionV2,
  cmd: StudioCommand
): { inverse: StudioCommand; summary: string } {
  const screen = def.screens.find((s) => s.id === cmd.screenId);
  if (!screen) throw new Error(`Screen "${cmd.screenId}" not found.`);

  switch (cmd.type) {
    case 'addComponent': {
      const parentLoc = findNode(screen.root, cmd.parentId);
      if (!parentLoc) throw new Error(`Parent "${cmd.parentId}" not found on screen "${cmd.screenId}".`);
      const existing = findNode(screen.root, cmd.component.id);
      if (existing) throw new Error(`Component id "${cmd.component.id}" already exists on screen "${cmd.screenId}".`);
      const children = parentLoc.node.children || (parentLoc.node.children = []);
      const idx = cmd.index === undefined ? children.length : Math.min(cmd.index, children.length);
      children.splice(idx, 0, structuredClone(cmd.component));
      return {
        inverse: { type: 'removeComponent', screenId: cmd.screenId, componentId: cmd.component.id },
        summary: `Added ${cmd.component.type} (${cmd.component.id}) to ${cmd.parentId}`,
      };
    }

    case 'updateComponent': {
      const loc = findNode(screen.root, cmd.componentId);
      if (!loc) throw new Error(`Component "${cmd.componentId}" not found on screen "${cmd.screenId}".`);
      const node = loc.node;
      const prevPatch: z.infer<typeof updateComponentCmd>['patch'] = {};

      if (cmd.patch.props) {
        prevPatch.props = { ...(node.props || {}) };
        node.props = { ...(node.props || {}), ...cmd.patch.props };
      }
      if (cmd.patch.layout) {
        prevPatch.layout = { ...(node.layout || {}) };
        node.layout = { ...(node.layout || {}), ...cmd.patch.layout };
      }
      if (cmd.patch.style) {
        prevPatch.style = { ...(node.style || {}) };
        node.style = { ...(node.style || {}), ...cmd.patch.style };
      }
      if (cmd.patch.bindings) {
        const prevB: Record<string, z.infer<typeof bindingRefSchema> | null> = {};
        const nextB = { ...(node.bindings || {}) };
        for (const [k, v] of Object.entries(cmd.patch.bindings)) {
          prevB[k] = nextB[k] ?? null;
          if (v === null) delete nextB[k];
          else nextB[k] = v;
        }
        prevPatch.bindings = prevB;
        node.bindings = Object.keys(nextB).length ? nextB : undefined;
      }
      if (cmd.patch.actions) {
        const prevA: Record<string, z.infer<typeof actionTriggerSchema>[] | null> = {};
        const nextA = { ...(node.actions || {}) };
        for (const [k, v] of Object.entries(cmd.patch.actions)) {
          prevA[k] = nextA[k] ?? null;
          if (v === null) delete nextA[k];
          else nextA[k] = v;
        }
        prevPatch.actions = prevA;
        node.actions = Object.keys(nextA).length ? nextA : undefined;
      }
      if (cmd.patch.visibility !== undefined) {
        prevPatch.visibility = node.visibility ?? null;
        if (cmd.patch.visibility === null) delete node.visibility;
        else node.visibility = cmd.patch.visibility;
      }

      return {
        inverse: { type: 'updateComponent', screenId: cmd.screenId, componentId: cmd.componentId, patch: prevPatch },
        summary: `Updated ${node.type} (${cmd.componentId})`,
      };
    }

    case 'removeComponent': {
      const loc = findNode(screen.root, cmd.componentId);
      if (!loc) throw new Error(`Component "${cmd.componentId}" not found on screen "${cmd.screenId}".`);
      if (!loc.parent) throw new Error(`Cannot remove root component "${cmd.componentId}".`);
      const [removed] = loc.parent.children!.splice(loc.index, 1);
      return {
        inverse: { type: 'addComponent', screenId: cmd.screenId, parentId: loc.parent.id, index: loc.index, component: removed },
        summary: `Removed ${removed.type} (${cmd.componentId})`,
      };
    }

    case 'moveComponent': {
      const loc = findNode(screen.root, cmd.componentId);
      if (!loc) throw new Error(`Component "${cmd.componentId}" not found on screen "${cmd.screenId}".`);
      if (!loc.parent) throw new Error(`Cannot move root component "${cmd.componentId}".`);
      const targetLoc = findNode(screen.root, cmd.targetParentId);
      if (!targetLoc) throw new Error(`Target parent "${cmd.targetParentId}" not found.`);
      if (isDescendant(loc.node, cmd.targetParentId)) {
        throw new Error(`Cannot move "${cmd.componentId}" into itself or its descendant "${cmd.targetParentId}".`);
      }
      const oldParentId = loc.parent.id;
      const oldIndex = loc.index;
      const [moved] = loc.parent.children!.splice(oldIndex, 1);
      const targetChildren = targetLoc.node.children || (targetLoc.node.children = []);
      const idx = cmd.index === undefined ? targetChildren.length : Math.min(cmd.index, targetChildren.length);
      targetChildren.splice(idx, 0, moved);
      return {
        inverse: { type: 'moveComponent', screenId: cmd.screenId, componentId: cmd.componentId, targetParentId: oldParentId, index: oldIndex },
        summary: `Moved ${moved.type} (${cmd.componentId}) to ${cmd.targetParentId}`,
      };
    }

    case 'duplicateComponent': {
      const loc = findNode(screen.root, cmd.componentId);
      if (!loc) throw new Error(`Component "${cmd.componentId}" not found on screen "${cmd.screenId}".`);
      if (!loc.parent) throw new Error(`Cannot duplicate root component "${cmd.componentId}".`);
      const usedIds = collectIds(screen.root);
      const clone = cloneWithFreshIds(loc.node, usedIds, cmd.newIdPrefix);
      const insertAt = loc.index + 1;
      loc.parent.children!.splice(insertAt, 0, clone);
      return {
        inverse: { type: 'removeComponent', screenId: cmd.screenId, componentId: clone.id },
        summary: `Duplicated ${loc.node.type} (${cmd.componentId} -> ${clone.id})`,
      };
    }

    case 'defineReusable': {
      if (def.reusableComponents[cmd.reusableId]) throw new Error(`Reusable component "${cmd.reusableId}" already exists.`);
      let root = cmd.root ? structuredClone(cmd.root) : undefined;
      if (!root) {
        if (!cmd.componentId) throw new Error('defineReusable needs componentId or root.');
        const loc = findNode(screen.root, cmd.componentId);
        if (!loc) throw new Error(`Component "${cmd.componentId}" not found on screen "${cmd.screenId}".`);
        root = structuredClone(loc.node);
      }
      def.reusableComponents[cmd.reusableId] = { name: cmd.name, root, slots: [] };
      return {
        inverse: { type: 'removeReusable', screenId: cmd.screenId, reusableId: cmd.reusableId },
        summary: `Saved "${cmd.name}" as a reusable component`,
      };
    }

    case 'removeReusable': {
      const existing = def.reusableComponents[cmd.reusableId];
      if (!existing) throw new Error(`Reusable component "${cmd.reusableId}" not found.`);
      const used = def.screens.some((sc) => usesInstance(sc.root, cmd.reusableId));
      if (used) throw new Error(`Reusable component "${cmd.reusableId}" is still used on a screen.`);
      delete def.reusableComponents[cmd.reusableId];
      return {
        inverse: { type: 'defineReusable', screenId: cmd.screenId, reusableId: cmd.reusableId, name: existing.name, root: existing.root },
        summary: `Removed reusable component "${existing.name}"`,
      };
    }

    case 'bindData': {
      const loc = findNode(screen.root, cmd.componentId);
      if (!loc) throw new Error(`Component "${cmd.componentId}" not found on screen "${cmd.screenId}".`);
      const prev = loc.node.bindings?.[cmd.prop] ?? null;
      const nextB = { ...(loc.node.bindings || {}) };
      if (cmd.binding === null) delete nextB[cmd.prop];
      else nextB[cmd.prop] = cmd.binding;
      loc.node.bindings = Object.keys(nextB).length ? nextB : undefined;
      return {
        inverse: { type: 'bindData', screenId: cmd.screenId, componentId: cmd.componentId, prop: cmd.prop, binding: prev },
        summary: `Bound ${cmd.componentId}.${cmd.prop}`,
      };
    }
  }
}

export function applyCommandBatch(
  definition: AppDefinitionV2,
  rawBatch: unknown,
  options: { expectedRevision?: number } = {}
): CommandResult | CommandFailure {
  if (options.expectedRevision !== undefined && definition.revision !== options.expectedRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      error: `Revision mismatch: expected ${options.expectedRevision}, current is ${definition.revision}.`,
    };
  }

  const parsed = commandBatchSchema.safeParse(rawBatch);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_BATCH',
      error: parsed.error.issues[0]?.message || 'Invalid command batch.',
    };
  }

  const working = structuredClone(definition);
  const inverses: StudioCommand[] = [];
  const changes: string[] = [];

  for (let i = 0; i < parsed.data.length; i++) {
    try {
      const { inverse, summary } = applySingle(working, parsed.data[i]);
      inverses.unshift(inverse);
      changes.push(summary);
    } catch (err) {
      return {
        ok: false,
        code: 'COMMAND_FAILED',
        error: err instanceof Error ? err.message : String(err),
        failedIndex: i,
      };
    }
  }

  working.revision = definition.revision + 1;

  const schemaCheck = appDefinitionV2Schema.safeParse(working);
  if (!schemaCheck.success) {
    return {
      ok: false,
      code: 'VALIDATION_FAILED',
      error: schemaCheck.error.issues[0]?.message || 'Resulting definition failed V2 schema validation.',
    };
  }

  const regErrors: string[] = [];
  for (const screen of schemaCheck.data.screens) {
    validateComponentAgainstRegistry(screen.root, regErrors);
  }
  for (const reusable of Object.values(schemaCheck.data.reusableComponents)) validateComponentAgainstRegistry(reusable.root, regErrors);
  if (regErrors.length > 0) {
    return {
      ok: false,
      code: 'VALIDATION_FAILED',
      error: regErrors[0],
    };
  }

  return {
    ok: true,
    definition: schemaCheck.data,
    inverseBatch: inverses,
    changes,
  };
}
