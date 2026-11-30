/**
 * Visual Feedback Loop (static pass). Finds layout, contrast, RTL and data-state problems in an
 * AppDefinitionV2 without rendering it, so the studio and the AI can fix them right after an edit.
 */
import type { AppDefinitionV2, ComponentNode } from './definition';

export type LintSeverity = 'error' | 'warning' | 'info';
export interface LintIssue {
  rule: 'contrast' | 'tiny-text' | 'tap-target' | 'overflow' | 'rtl' | 'missing-alt' | 'empty-state' | 'unbound-repeater' | 'low-opacity';
  severity: LintSeverity;
  screenId: string;
  componentId: string;
  message: string;
  /** One sentence the AI can be sent back to fix the problem. */
  fix: string;
}

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function rgb(hex: string): [number, number, number] | null {
  if (!HEX.test(hex)) return null;
  let h = hex.slice(1);
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}
function luminance([r, g, b]: [number, number, number]) {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function contrastRatio(a: string, b: string): number | null {
  const x = rgb(a);
  const y = rgb(b);
  if (!x || !y) return null;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

const TOKEN_TO_THEME: Record<string, 'primary' | 'accent' | 'surface' | 'background' | 'text' | 'muted'> = {
  'color.primary': 'primary',
  'color.accent': 'accent',
  'color.surface': 'surface',
  'color.background': 'background',
  'color.text': 'text',
  'color.muted': 'muted',
};

export function lintDefinition(def: AppDefinitionV2): LintIssue[] {
  const issues: LintIssue[] = [];
  const themeColor = (key: 'primary' | 'accent' | 'surface' | 'background' | 'text' | 'muted') => {
    const v = def.theme[key];
    return typeof v === 'string' && HEX.test(v) ? v : undefined;
  };
  const color = (v: unknown): string | undefined => {
    if (typeof v === 'string') return HEX.test(v) ? v : undefined;
    const token = (v as { token?: string } | undefined)?.token;
    if (!token) return undefined;
    const t = def.tokens[token];
    if (typeof t === 'string' && HEX.test(t)) return t;
    const k = TOKEN_TO_THEME[token];
    return k ? themeColor(k) : undefined;
  };
  const num = (v: unknown): number | undefined => {
    if (typeof v === 'number') return v;
    const token = (v as { token?: string } | undefined)?.token;
    const t = token ? def.tokens[token] : undefined;
    return typeof t === 'number' ? t : undefined;
  };
  const rtl = def.theme.direction === 'rtl';

  const visit = (screenId: string, node: ComponentNode, parentBg: string | undefined, insideRepeater: boolean) => {
    const add = (rule: LintIssue['rule'], severity: LintSeverity, message: string, fix: string) =>
      issues.push({ rule, severity, screenId, componentId: node.id, message, fix });
    const props = (node.props || {}) as Record<string, unknown>;
    const bg = color(node.style?.background) ?? parentBg;
    const fg = color(node.style?.color) ?? themeColor('text');
    const size = num(node.style?.fontSize);

    if (node.style?.hidden !== true) {
      if ((node.type === 'Text' || node.type === 'Button') && fg && bg) {
        const ratio = contrastRatio(fg, bg);
        const large = (size ?? 14) >= 18 || ((size ?? 14) >= 14 && node.style?.fontWeight === 'bold');
        const need = large ? 3 : 4.5;
        if (ratio !== null && ratio < need) {
          add('contrast', ratio < 3 ? 'error' : 'warning', `Text contrast is ${ratio.toFixed(1)}:1 (needs ${need}:1).`, `Change the text or background colour of "${node.id}" so contrast is at least ${need}:1.`);
        }
      }
      if (node.type === 'Text' && size !== undefined && size < 11) {
        add('tiny-text', 'warning', `Font size ${size}px is hard to read.`, `Raise the font size of "${node.id}" to at least 12.`);
      }
      if (node.type === 'Button') {
        const h = typeof node.layout?.height === 'number' ? node.layout.height : node.style?.minHeight;
        if (typeof h === 'number' && h < 40) add('tap-target', 'warning', `Button height ${h}px is below the 40px tap target.`, `Make "${node.id}" at least 44px tall.`);
      }
      if (node.type === 'Image' && !props.alt && !node.bindings?.alt) {
        add('missing-alt', 'info', 'Image has no alternative text.', `Add alt text to "${node.id}".`);
      }
      if (node.style?.opacity !== undefined && node.style.opacity < 0.4 && (node.type === 'Text' || node.type === 'Button')) {
        add('low-opacity', 'warning', 'Opacity below 0.4 makes this hard to read.', `Raise the opacity of "${node.id}" to at least 0.6.`);
      }
      const fixedWidth = typeof node.layout?.width === 'number' ? node.layout.width : undefined;
      if (fixedWidth !== undefined && fixedWidth > 360) {
        add('overflow', 'warning', `Fixed width ${fixedWidth}px is wider than a phone screen.`, `Use width "fill" for "${node.id}".`);
      }
      if (node.layout?.direction === 'row' && !node.layout.wrap && (node.children?.length ?? 0) > 4) {
        add('overflow', 'warning', 'More than 4 items in a non-wrapping row can overflow.', `Enable wrap or use a column or grid for "${node.id}".`);
      }
      if (rtl && node.type === 'Text' && !insideRepeater && typeof props.text === 'string' && /[A-Za-z]/.test(props.text) && /[؀-ۿ]/.test(props.text)) {
        add('rtl', 'info', 'Mixed Arabic and Latin text may reorder in RTL.', `Keep the text of "${node.id}" in one language.`);
      }
    }

    if (node.type === 'Repeater') {
      if (!node.bindings?.data) add('unbound-repeater', 'error', 'Repeater has no data binding.', `Bind "${node.id}" to a data source.`);
      const states = new Set<string>([...Object.keys(node.variants || {}), ...(Array.isArray(props.states) ? (props.states as string[]) : [])]);
      if (!['loading', 'empty', 'error'].every((s) => states.has(s))) {
        add('empty-state', 'info', 'Repeater is missing loading, empty or error states.', `Add loading, empty and error states to "${node.id}".`);
      }
    }

    const kids = [...(node.children || []), ...Object.values(node.slots || {}).flat()];
    for (const child of kids) visit(screenId, child, bg, insideRepeater || node.type === 'Repeater');
  };
  const pageBg = themeColor('background');
  for (const s of def.screens) visit(s.id, s.root, color(s.background) ?? pageBg, false);
  return issues;
}

export function summarizeLint(issues: LintIssue[]) {
  return {
    errors: issues.filter((i) => i.severity === 'error').length,
    warnings: issues.filter((i) => i.severity === 'warning').length,
    info: issues.filter((i) => i.severity === 'info').length,
  };
}
