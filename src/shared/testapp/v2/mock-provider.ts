/**
 * Deterministic stand-in for an AI provider, used only for acceptance testing (TESTAPP_AI_MOCK=1, never in production).
 * It reads the same prompt the real model gets and answers with structured V2 commands by simple keyword rules,
 * so the whole AI path (prompt -> tool output -> validation -> impact -> approval -> persistence) runs without a key.
 */
import type { AiProvider } from '../ai';

type Node = { id: string; type: string; props?: Record<string, unknown>; style?: Record<string, unknown>; bindings?: Record<string, unknown>; children?: Node[] };

function find(node: Node, id: string): Node | undefined {
  if (node.id === id) return node;
  for (const c of node.children || []) {
    const hit = find(c, id);
    if (hit) return hit;
  }
  return undefined;
}

export const deterministicStudioProvider: AiProvider = async (args) => {
  const done = (toolInput: Record<string, unknown>) => ({ text: '', toolInput, inputTokens: 5, outputTokens: 5 });
  if (args.tool?.name !== 'studio_v2_reply') return done({ reply: 'The deterministic test provider only supports the V2 studio.' });
  const ctx = JSON.parse(args.user) as { mode: string; screenId: string; componentId?: string; request: string; current: { screens: { id: string; root: Node }[] } };
  const request = ctx.request || '';
  const lower = request.toLowerCase();
  const screen = ctx.current.screens.find((s) => s.id === ctx.screenId) || ctx.current.screens[0];
  const target = ctx.componentId ? find(screen.root, ctx.componentId) : undefined;

  if (ctx.mode === 'review') {
    return done({ reply: `Review: screen "${screen.id}" has ${JSON.stringify(screen.root).match(/"type"/g)?.length ?? 0} components. No changes made.` });
  }
  if (!target) return done({ reply: 'Select a component on the canvas first, so I know what to change.' });

  if (/\b(remove|delete)\b/.test(lower)) {
    return done({ reply: `Removing ${target.id}.`, commands: [{ type: 'removeComponent', screenId: screen.id, componentId: target.id }] });
  }
  const quoted = request.match(/["“'‘]([^"”'’]{1,120})["”'’]/)?.[1];
  const after = request.match(/\bto\s+(.{1,120})$/i)?.[1]?.trim();
  const text = quoted || after;
  if (text && /\b(rename|change|set|make|text|title)\b/.test(lower) && !/\b(bigger|larger|red)\b/.test(lower)) {
    const prop = target.type === 'Button' ? 'label' : 'text';
    const patch: Record<string, unknown> = { props: { [prop]: text } };
    if (target.bindings && prop in target.bindings) patch.bindings = { [prop]: null };
    return done({ reply: `Set the ${prop} of ${target.id} to "${text}".`, commands: [{ type: 'updateComponent', screenId: screen.id, componentId: target.id, patch }] });
  }
  if (/\b(bigger|larger)\b/.test(lower)) {
    const size = typeof target.style?.fontSize === 'number' ? target.style.fontSize : 14;
    return done({ reply: `Increased the font size of ${target.id} to ${size + 4}.`, commands: [{ type: 'updateComponent', screenId: screen.id, componentId: target.id, patch: { style: { fontSize: size + 4 } } }] });
  }
  if (/\bred\b/.test(lower)) {
    return done({ reply: `Colored ${target.id} red.`, commands: [{ type: 'updateComponent', screenId: screen.id, componentId: target.id, patch: { style: { color: '#DC2626' } } }] });
  }
  return done({ reply: 'The test provider understands: rename to "..", bigger, red, remove. Nothing was changed.' });
};
