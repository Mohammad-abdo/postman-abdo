import { z } from 'zod';
import { customizationSchema, Customization } from './customize';
import { Component, titleCommand } from './components';
import { Bundle } from '../types';

export const commandBatch = z.object({ current: customizationSchema.nullable(), commands: z.array(titleCommand).min(1).max(16) }).strict();

// V1 properties stay intact. Generated sections remain in their source version.
export function migrateDesign(current: Customization | null): Customization {
  return customizationSchema.parse({ ...current, v: 2, components: current?.components || { cards: [] } });
}

export function applyComponentCommands(input: z.infer<typeof commandBatch>, design: NonNullable<Bundle['schema']['design']>) {
  const batch = commandBatch.parse(input);
  const next = migrateDesign(batch.current);
  const cards = next.components!.cards;
  for (const command of batch.commands) {
    const sections = command.screen === 'home' ? next.home ?? design.screens.home?.sections
      : next.pages?.find(p => p.id === command.screen)?.sections ?? design.screens['page.' + command.screen]?.sections;
    const matches = sections?.filter(s => s.id === command.section) || [];
    if (matches.length !== 1 || !['list', 'grid', 'rail', 'hero', 'chips'].includes(matches[0].type))
      throw new Error('Select a section that displays item cards.');
    let card = cards.find(c => c.screen === command.screen && c.section === command.section);
    if (!card) {
      card = { screen: command.screen, section: command.section, root: { id: 'card', type: 'Container', children: [{ id: 'title', type: 'Text', slot: 'title' }] } };
      cards.push(card);
    }
    function findTitle(node: Component): Component | undefined {
      if (node.type === 'Text') return node.slot === 'title' ? node : undefined;
      for (const child of node.children) {
        const title = findTitle(child);
        if (title) return title;
      }
    }
    const title = findTitle(card.root);
    if (title?.type !== 'Text') throw new Error('Missing title component.');
    title.props = { text: command.text };
    delete title.bindings;
  }
  return customizationSchema.parse(next);
}
