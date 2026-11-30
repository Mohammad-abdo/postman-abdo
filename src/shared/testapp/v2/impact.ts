/**
 * Change Impact Analyzer for App Studio V2.
 * Compares before/after AppDefinitionV2 states (and command batches) to detect
 * destructive or out-of-scope changes beyond simple command-name checks.
 */
import { isAppLevelCommand, type StudioCommand } from './commands';
import type { AppDefinitionV2, ComponentNode } from './definition';

export interface ChangeImpact {
  /** App-level settings changed (theme, brand, tabs, A/B): always shown to the person and approved before they are stored. */
  appLevel: boolean;
  destructive: boolean;
  outOfScope: boolean;
  reasons: string[];
  stats: {
    addedComponents: number;
    removedComponents: number;
    modifiedComponents: number;
    bindingChanges: number;
    actionChanges: number;
    dataSourceChanges: number;
  };
}

function indexComponents(def: AppDefinitionV2): Map<string, { screenId: string; node: ComponentNode }> {
  const map = new Map<string, { screenId: string; node: ComponentNode }>();
  const walk = (screenId: string, node: ComponentNode) => {
    map.set(`${screenId}:${node.id}`, { screenId, node });
    for (const child of node.children || []) walk(screenId, child);
  };
  for (const s of def.screens) walk(s.id, s.root);
  return map;
}

export function analyzeChangeImpact(
  before: AppDefinitionV2,
  after: AppDefinitionV2,
  commands: StudioCommand[],
  options: { targetComponentId?: string; maxTouchedComponents?: number } = {}
): ChangeImpact {
  const beforeMap = indexComponents(before);
  const afterMap = indexComponents(after);
  const reasons: string[] = [];

  let addedComponents = 0;
  let removedComponents = 0;
  let modifiedComponents = 0;
  let bindingChanges = 0;
  let actionChanges = 0;

  for (const [key, entry] of beforeMap) {
    const next = afterMap.get(key);
    if (!next) {
      removedComponents++;
      if ((entry.node.children || []).length > 0 || entry.node.type === 'Repeater' || entry.node.type === 'Container') {
        reasons.push(`Removed container/subtree "${entry.node.id}" (${entry.node.type}).`);
      }
      continue;
    }
    const prevJson = JSON.stringify({ ...entry.node, children: undefined });
    const nextJson = JSON.stringify({ ...next.node, children: undefined });
    if (prevJson !== nextJson) {
      modifiedComponents++;
      if (JSON.stringify(entry.node.bindings || {}) !== JSON.stringify(next.node.bindings || {})) {
        bindingChanges++;
      }
      if (JSON.stringify(entry.node.actions || {}) !== JSON.stringify(next.node.actions || {})) {
        actionChanges++;
      }
    }
  }

  for (const key of afterMap.keys()) {
    if (!beforeMap.has(key)) addedComponents++;
  }

  const dataSourceChanges =
    JSON.stringify(before.dataSources) !== JSON.stringify(after.dataSources) ? 1 : 0;

  if (removedComponents > 0 && !reasons.some((r) => r.startsWith('Removed'))) {
    reasons.push(`Removed ${removedComponents} component(s).`);
  }
  if (bindingChanges > 0) {
    reasons.push(`Changed data bindings on ${bindingChanges} component(s).`);
  }
  if (actionChanges > 0) {
    reasons.push(`Changed actions/events on ${actionChanges} component(s).`);
  }
  if (commands.some((c) => c.type === 'moveComponent')) {
    reasons.push('Moved component across containers (verify binding scope).');
  }

  const appLevel = commands.some((c) => isAppLevelCommand(c));
  if (appLevel) {
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (!same(before.theme, after.theme)) reasons.push('Changes the app theme (colors, fonts or style).');
    if (!same(before.brand, after.brand)) reasons.push('Changes the brand (name, tagline, icon or logo).');
    if (!same(before.tabs, after.tabs)) reasons.push('Changes the tab bar.');
    if (!same(before.ab, after.ab)) reasons.push('Changes A/B test settings (nothing is started or published).');
  }

  const maxTouched = options.maxTouchedComponents ?? 8;
  const totalTouched = addedComponents + removedComponents + modifiedComponents;
  const outOfScope =
    totalTouched > maxTouched ||
    (Boolean(options.targetComponentId) &&
      modifiedComponents > 1 &&
      commands.some((c) => 'componentId' in c && c.componentId !== options.targetComponentId));

  if (outOfScope) {
    reasons.push(`Change touched ${totalTouched} components (exceeds scope threshold ${maxTouched}).`);
  }

  const destructive =
    removedComponents > 0 ||
    dataSourceChanges > 0 ||
    bindingChanges > 1 ||
    totalTouched > maxTouched;

  return {
    appLevel,
    destructive,
    outOfScope: outOfScope || appLevel,
    reasons,
    stats: {
      addedComponents,
      removedComponents,
      modifiedComponents,
      bindingChanges,
      actionChanges,
      dataSourceChanges,
    },
  };
}
