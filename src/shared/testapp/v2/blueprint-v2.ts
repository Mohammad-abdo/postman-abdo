/**
 * Design Intelligence Engine & Application Blueprint V2.
 * Reuses area/archetype analysis from `design/blueprint.ts` while remaining
 * completely decoupled from V1 `DesignSection[]`.
 */
import { Archetype, archetypeOf, buildAreas } from '../design/blueprint';
import type { Bundle } from '../types';
import type { ApiIntelligenceCatalog } from './catalog';

export interface DesignPatternSpec {
  id: string;
  appType: string;
  designDirection: string;
  recommendedComponents: string[];
  navigationStyle: 'tabs' | 'drawer' | 'stack';
  rules: string[];
}

export const DESIGN_PATTERNS: Record<string, DesignPatternSpec> = {
  'ecommerce-catalog': {
    id: 'ecommerce-catalog',
    appType: 'ecommerce',
    designDirection: 'modern-minimal',
    recommendedComponents: ['Container', 'Repeater', 'Image', 'Text', 'Button'],
    navigationStyle: 'tabs',
    rules: [
      'Highlight featured products in a 2-column grid or horizontal rail.',
      'Display product image, title, and formatted price clearly on each card.',
      'Separate category chips from product lists using explicit dataPath bindings.',
    ],
  },
  'crm-dashboard': {
    id: 'crm-dashboard',
    appType: 'crm',
    designDirection: 'clean-enterprise',
    recommendedComponents: ['Container', 'Repeater', 'Text', 'Button'],
    navigationStyle: 'tabs',
    rules: [
      'Prioritize key customer metrics and recent activity lists.',
      'Keep action triggers explicit and separated from read-only cards.',
    ],
  },
  'order-management': {
    id: 'order-management',
    appType: 'orders',
    designDirection: 'structured-status',
    recommendedComponents: ['Container', 'Repeater', 'Text', 'Button'],
    navigationStyle: 'tabs',
    rules: [
      'Show order identifier, status, total, and date in a scannable stack.',
      'Do not guess numeric status meanings without user confirmation.',
    ],
  },
  'food-delivery': {
    id: 'food-delivery',
    appType: 'food-delivery',
    designDirection: 'vibrant-visual',
    recommendedComponents: ['Container', 'Repeater', 'Image', 'Text', 'Button'],
    navigationStyle: 'tabs',
    rules: [
      'Lead with high-contrast imagery, menu categories, and quick-add actions.',
    ],
  },
  'hub-portal': {
    id: 'hub-portal',
    appType: 'portal',
    designDirection: 'modular-hub',
    recommendedComponents: ['Container', 'Repeater', 'Text', 'Button'],
    navigationStyle: 'tabs',
    rules: [
      'Group endpoints by feature area and expose write operations as explicit forms.',
    ],
  },
};

export interface BlueprintScreenV2 {
  id: string;
  title: string;
  purpose: string;
  dataSources: string[];
  recommendedPattern: string;
}

export interface ApplicationBlueprintV2 {
  appType: string;
  archetype: Archetype;
  targetUser: 'customer' | 'operator' | 'general';
  designDirection: string;
  language: 'ar' | 'en';
  direction: 'rtl' | 'ltr';
  patternId: string;
  screens: BlueprintScreenV2[];
  unresolvedCapabilities: string[];
  ambiguousFields: ApiIntelligenceCatalog['entities'][number]['ambiguousFields'];
}

const ARABIC_CHAR = /[\u0600-\u06FF]/;

function detectLanguage(bundle: Bundle): 'ar' | 'en' {
  const sampleText = [
    bundle.model.meta.name,
    ...bundle.model.endpoints.slice(0, 10).map((e) => e.name),
  ].join(' ');
  return ARABIC_CHAR.test(sampleText) ? 'ar' : 'en';
}

function selectPattern(archetype: Archetype, catalog: ApiIntelligenceCatalog): DesignPatternSpec {
  const names = catalog.entities.map((e) => e.id.toLowerCase()).join(' ');
  if (/restaurant|menu|meal|food/.test(names)) return DESIGN_PATTERNS['food-delivery'];
  if (/order|invoice|shipment/.test(names) && archetype === 'dashboard') return DESIGN_PATTERNS['order-management'];
  if (/lead|customer|client|deal/.test(names)) return DESIGN_PATTERNS['crm-dashboard'];
  if (archetype === 'catalog' || /product|item|cart/.test(names)) return DESIGN_PATTERNS['ecommerce-catalog'];
  return DESIGN_PATTERNS['hub-portal'];
}

export function buildApplicationBlueprintV2(
  bundle: Bundle,
  catalog: ApiIntelligenceCatalog
): ApplicationBlueprintV2 {
  const designEntities = bundle.schema.design?.entities || {};
  const actionByEndpoint = new Map(Object.values(bundle.schema.actions).map((a) => [a.endpoint, a]));
  const areas = buildAreas(bundle.model, designEntities, (key) => actionByEndpoint.get(key));
  const archetype = archetypeOf(areas, designEntities);
  const pattern = selectPattern(archetype, catalog);
  const language = detectLanguage(bundle);
  const direction = language === 'ar' ? 'rtl' : 'ltr';

  const readActionIds = catalog.endpoints.filter((e) => !e.isWrite).flatMap((e) => e.actionIds);
  const screens: BlueprintScreenV2[] = [
    {
      id: 'home',
      title: language === 'ar' ? 'الرئيسية' : 'Home',
      purpose: `Primary ${pattern.appType} overview`,
      dataSources: readActionIds.slice(0, 4),
      recommendedPattern: pattern.id,
    },
    ...areas.slice(0, 6).map((area) => ({
      id: area.id,
      title: area.name,
      purpose: `Manage or browse ${area.name}`,
      dataSources: area.actions.filter((a) => readActionIds.includes(a)).slice(0, 4),
      recommendedPattern: pattern.id,
    })),
  ];

  const unresolvedCapabilities: string[] = [];
  const hasCart = catalog.entities.some((e) => e.id.includes('cart'));
  const hasCheckout = catalog.endpoints.some((e) => /checkout/i.test(e.path));
  if (pattern.appType === 'ecommerce' && !hasCart) unresolvedCapabilities.push('cart-storage');
  if (pattern.appType === 'ecommerce' && !hasCheckout) unresolvedCapabilities.push('checkout');
  if (catalog.relationStatus === 'unanalyzed') unresolvedCapabilities.push('endpoint-relations-unanalyzed');

  const ambiguousFields = catalog.entities.flatMap((e) => e.ambiguousFields);

  return {
    appType: pattern.appType,
    archetype,
    targetUser: pattern.appType === 'crm' || pattern.appType === 'orders' ? 'operator' : 'customer',
    designDirection: pattern.designDirection,
    language,
    direction,
    patternId: pattern.id,
    screens,
    unresolvedCapabilities,
    ambiguousFields,
  };
}
