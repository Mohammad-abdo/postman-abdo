import { z } from 'zod';

const id = z.string().min(1).max(160);
export const componentTarget = z.object({ screen: id, section: id }).strict();
export const titleCommand = componentTarget.extend({
  type: z.literal('setCardTitle'), text: z.string().min(1).max(160),
}).strict();
export const componentRegistry = { Container: { children: true }, Text: { children: false } } as const;
const layout = z.object({ direction: z.enum(['column', 'row']).optional(), gap: z.number().int().min(0).max(32).optional() }).strict();
const style = z.object({ color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), colorToken: id.optional(), fontWeight: z.enum(['normal', 'bold']).optional() }).strict();
const appearance = z.object({ layout: layout.optional(), style: style.optional() }).strict();
const base = appearance.extend({
  id, variant: id.optional(), slot: z.literal('title').optional(),
  responsive: z.object({ wide: appearance.optional() }).strict().optional(),
  visibility: z.enum(['always', 'hasTitle']).optional(),
  actions: z.array(z.never()).max(0).optional(),
});
const leaf = base.extend({ type: z.literal('Text'), props: z.object({ text: z.string().max(160) }).strict().optional(),
  bindings: z.object({ text: z.literal('item.title') }).strict().optional() }).strict();
type Leaf = z.infer<typeof leaf>;
export type Component = Leaf | (z.infer<typeof base> & { type: 'Container'; children: Component[] });
function tree(depth: number): z.ZodType<Component> {
  if (!depth) return leaf;
  return z.discriminatedUnion('type', [leaf, base.extend({ type: z.literal('Container'), children: z.array(tree(depth - 1)).min(1).max(8) }).strict()]);
}
export const definition = z.object({
  tokens: z.record(id, z.string().regex(/^#[0-9a-f]{6}$/i)).optional(),
  cards: z.array(componentTarget.extend({ root: tree(4) }).strict()).max(80),
}).strict().superRefine((doc, ctx) => {
  const targets = new Set<string>();
  let count = 0;
  for (const card of doc.cards) {
    const key = JSON.stringify([card.screen, card.section]);
    const ids = new Set<string>();
    const visit = (node: Component) => {
      if (ids.has(node.id)) ctx.addIssue({ code: 'custom', message: 'Duplicate component ID' });
      ids.add(node.id);
      count++;
      if (node.type === 'Container') node.children.forEach(visit);
    };
    visit(card.root);
    if (targets.has(key)) ctx.addIssue({ code: 'custom', message: 'Duplicate title slot' });
    targets.add(key);
  }
  if (count > 256) ctx.addIssue({ code: 'custom', message: 'Too many components' });
});
