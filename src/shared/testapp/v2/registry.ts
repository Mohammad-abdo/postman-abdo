/**
 * Component Registry for App Studio V2.
 * Defines allowed properties, child rules, bindable fields, events, and states
 * for every component type used by both the visual builder and AI tools.
 */
import type { ComponentLayout, ComponentNode, ComponentStyle, ComponentType } from './definition';

export interface ComponentSpec {
  type: ComponentType;
  label: string;
  category: 'layout' | 'basic' | 'form' | 'data' | 'reuse' | 'legacy';
  allowsChildren: boolean;
  maxChildren?: number;
  bindableProps: readonly string[];
  allowedEvents: readonly string[];
  supportsStates: readonly ('loading' | 'empty' | 'error')[];
  defaultProps: Record<string, unknown>;
  defaultLayout?: ComponentLayout;
  defaultStyle?: ComponentStyle;
}

export const COMPONENT_REGISTRY: Record<ComponentType, ComponentSpec> = {
  Container: {
    type: 'Container',
    label: 'Container',
    category: 'layout',
    allowsChildren: true,
    bindableProps: [],
    allowedEvents: ['onPress'],
    supportsStates: [],
    defaultProps: {},
    defaultLayout: { direction: 'column', gap: 8, align: 'stretch' },
    defaultStyle: {},
  },
  Repeater: {
    type: 'Repeater',
    label: 'Repeater',
    category: 'data',
    allowsChildren: true,
    maxChildren: 4,
    bindableProps: ['data'],
    allowedEvents: ['onItemPress'],
    supportsStates: ['loading', 'empty', 'error'],
    defaultProps: { source: '', layout: 'stack', columns: 1 },
    defaultLayout: { direction: 'column', gap: 10, align: 'stretch' },
    defaultStyle: {},
  },
  Text: {
    type: 'Text',
    label: 'Text',
    category: 'basic',
    allowsChildren: false,
    bindableProps: ['text'],
    allowedEvents: ['onPress'],
    supportsStates: [],
    defaultProps: { text: 'Text', variant: 'body' },
    defaultStyle: { fontSize: 14 },
  },
  Image: {
    type: 'Image',
    label: 'Image',
    category: 'basic',
    allowsChildren: false,
    bindableProps: ['src', 'alt'],
    allowedEvents: ['onPress'],
    supportsStates: [],
    defaultProps: { src: '', alt: '' },
    defaultStyle: { aspectRatio: 1, objectFit: 'cover', borderRadius: 8 },
  },
  Button: {
    type: 'Button',
    label: 'Button',
    category: 'basic',
    allowsChildren: false,
    bindableProps: ['label', 'disabled'],
    allowedEvents: ['onPress'],
    supportsStates: ['loading'],
    defaultProps: { label: 'Action', variant: 'primary' },
    defaultStyle: { borderRadius: 10 },
  },
  Input: {
    type: 'Input',
    label: 'Input',
    category: 'form',
    allowsChildren: false,
    bindableProps: ['placeholder', 'label'],
    allowedEvents: ['onSubmit'],
    supportsStates: [],
    // The typed value lives in screen state under `stateKey`; workflows and bindings (scope "state") read it from there.
    defaultProps: { stateKey: 'field', label: 'Label', placeholder: '', inputType: 'text' },
    defaultStyle: { borderRadius: 10, padding: 10 },
  },
  Icon: {
    type: 'Icon',
    label: 'Icon',
    category: 'basic',
    allowsChildren: false,
    bindableProps: [],
    allowedEvents: ['onPress'],
    supportsStates: [],
    defaultProps: { name: 'star' },
    defaultStyle: { fontSize: 24 },
  },
  Divider: {
    type: 'Divider',
    label: 'Divider',
    category: 'basic',
    allowsChildren: false,
    bindableProps: [],
    allowedEvents: [],
    supportsStates: [],
    defaultProps: {},
    defaultStyle: { marginTop: 8, marginBottom: 8 },
  },
  Badge: {
    type: 'Badge',
    label: 'Badge',
    category: 'basic',
    allowsChildren: false,
    bindableProps: ['text'],
    allowedEvents: ['onPress'],
    supportsStates: [],
    defaultProps: { text: 'New' },
    defaultStyle: { borderRadius: 999, paddingX: 10, paddingY: 4, fontSize: 12, fontWeight: 'semibold' },
  },
  Instance: {
    type: 'Instance',
    label: 'Reusable component',
    category: 'reuse',
    allowsChildren: false,
    bindableProps: [],
    allowedEvents: ['onPress'],
    supportsStates: [],
    // `ref` names an entry of definition.reusableComponents.
    defaultProps: { ref: '' },
    defaultStyle: {},
  },
  LegacySection: {
    type: 'LegacySection',
    label: 'Legacy Section (V1)',
    category: 'legacy',
    allowsChildren: false,
    bindableProps: ['title'],
    allowedEvents: [],
    supportsStates: ['loading', 'empty', 'error'],
    defaultProps: { section: null },
    defaultStyle: {},
  },
};

export function getComponentSpec(type: ComponentType): ComponentSpec {
  return COMPONENT_REGISTRY[type];
}

export function validateComponentAgainstRegistry(
  node: ComponentNode,
  errors: string[] = []
): string[] {
  const spec = COMPONENT_REGISTRY[node.type];
  if (!spec) {
    errors.push(`Unknown component type "${node.type}" on "${node.id}".`);
    return errors;
  }
  const children = node.children || [];
  if (!spec.allowsChildren && children.length > 0) {
    errors.push(`Component "${node.id}" (${node.type}) cannot have children.`);
  }
  if (spec.maxChildren !== undefined && children.length > spec.maxChildren) {
    errors.push(`Component "${node.id}" (${node.type}) exceeds maxChildren (${spec.maxChildren}).`);
  }
  if (node.bindings) {
    for (const prop of Object.keys(node.bindings)) {
      if (!spec.bindableProps.includes(prop)) {
        errors.push(`Property "${prop}" is not bindable on "${node.id}" (${node.type}).`);
      }
    }
  }
  if (node.actions) {
    for (const ev of Object.keys(node.actions)) {
      if (!spec.allowedEvents.includes(ev)) {
        errors.push(`Event "${ev}" is not supported on "${node.id}" (${node.type}).`);
      }
    }
  }
  for (const child of children) {
    validateComponentAgainstRegistry(child, errors);
  }
  for (const slotNodes of Object.values(node.slots || {})) {
    for (const slotChild of slotNodes) {
      validateComponentAgainstRegistry(slotChild, errors);
    }
  }
  return errors;
}
