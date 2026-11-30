/**
 * AI Studio V2 Command Bridge.
 * Replaces unrestricted JSON merge patches with structured Command Engine batches
 * validated against AppDefinitionV2 and Component Registry.
 */
import { z } from 'zod';
import { applyCommandBatch, commandBatchSchema, isAppLevelCommand, StudioCommand } from './commands';
import { AppDefinitionV2 } from './definition';
import { analyzeChangeImpact, ChangeImpact } from './impact';
import { readAppDefinition } from './migrate-v1';
import { LintIssue, lintDefinition } from './visual-lint';

export const studioV2TurnSchema = z.object({
  mode: z.enum(['design', 'edit', 'redesign', 'text', 'review']),
  prompt: z.string().trim().min(1).max(8000),
  current: z.unknown().nullable(),
  expectedRevision: z.number().int().min(0).optional(),
  screenId: z.string().max(160).default('home'),
  componentId: z.string().max(160).optional(),
  /** Earlier turns of this conversation, so follow-ups like "make it bigger" keep their meaning. */
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(2000) }).strict()).max(16).optional(),
  /** Business templates the person can pick a look from. Only their name, category and theme values are shared. */
  templates: z
    .array(
      z
        .object({
          id: z.string().max(80),
          name: z.string().max(80),
          category: z.string().max(60).optional(),
          theme: z.record(z.string().max(40), z.union([z.string().max(60), z.number()])).optional().refine((t) => !t || Object.keys(t).length <= 24, 'Too many theme values.'),
        })
        .strict()
    )
    .max(80)
    .optional(),
});
export type StudioV2Turn = z.infer<typeof studioV2TurnSchema>;

export const studioV2Tool = {
  name: 'studio_v2_reply',
  description: 'Reply to the user and optionally apply structured V2 component commands.',
  schema: {
    type: 'object',
    properties: {
      reply: { type: 'string' },
      commands: {
        type: 'array',
        description: 'Ordered atomic batch of V2 commands. Component commands: addComponent, updateComponent, removeComponent, moveComponent, duplicateComponent, bindData. App-level commands: setTheme {patch}, setBrand {patch}, setTabs {tabs}, setAb {patch}. The person approves app-level commands before they apply. Omit for review mode.',
        items: { type: 'object' },
      },
    },
    required: ['reply'],
  },
};

const aiAnswerSchema = z.object({
  reply: z.string().trim().min(1).max(8000),
  commands: z.array(z.unknown()).max(50).optional(),
});

/** Text mode may drop the API binding of the text it rewrites (otherwise the new text would stay hidden), and nothing else. */
const onlyClearsTextBinding = (b: Record<string, unknown> | undefined) =>
  b === undefined || Object.entries(b).every(([k, v]) => (k === 'text' || k === 'label') && v === null);

export function resolveStudioV2Turn(
  raw: unknown,
  input: StudioV2Turn
): {
  reply: string;
  definition: AppDefinitionV2 | null;
  inverseBatch: StudioCommand[];
  changes: string[];
  impact?: ChangeImpact;
  /** Visual feedback on the resulting design (contrast, overflow, RTL, data states). */
  lint?: LintIssue[];
  requiresApproval: boolean;
  pendingCommands?: StudioCommand[];
} {
  const answer = aiAnswerSchema.parse(raw);
  const commands = answer.commands || [];

  if (input.mode === 'review' || commands.length === 0) {
    return {
      reply: answer.reply,
      definition: null,
      inverseBatch: [],
      changes: [],
      requiresApproval: false,
    };
  }

  const parsedBatch = commandBatchSchema.parse(commands);
  const hasAppLevel = parsedBatch.some((c) => isAppLevelCommand(c));
  if (hasAppLevel && input.mode === 'text') {
    throw new Error('Text mode cannot change the theme, brand, tabs or A/B settings.');
  }

  if (input.mode === 'text') {
    for (const cmd of parsedBatch) {
      if (cmd.type !== 'updateComponent' || cmd.patch.layout || cmd.patch.style || cmd.patch.actions || !onlyClearsTextBinding(cmd.patch.bindings)) {
        throw new Error('Text mode may only update component text or label properties.');
      }
      if (input.componentId && cmd.componentId !== input.componentId) {
        throw new Error(`Text mode is scoped to component "${input.componentId}".`);
      }
    }
  }

  const currentRead = readAppDefinition(input.current);
  if (!currentRead.ok) {
    throw new Error(currentRead.error);
  }

  const res = applyCommandBatch(currentRead.definition, parsedBatch, {
    expectedRevision: input.expectedRevision,
  });
  if (!res.ok) {
    throw new Error(res.error);
  }

  const impact = analyzeChangeImpact(currentRead.definition, res.definition, parsedBatch, {
    targetComponentId: input.mode === 'edit' ? input.componentId : undefined,
  });

  // Redesign is an explicit request to rebuild the screen: apply it directly. The change list is returned and the inverse batch restores the old design.
  // App-level changes (theme, brand, tabs, A/B) always wait for the person, in every mode.
  if (hasAppLevel || (input.mode !== 'redesign' && (impact.destructive || impact.outOfScope))) {
    return {
      reply: answer.reply,
      definition: null,
      inverseBatch: [],
      changes: res.changes,
      impact,
      requiresApproval: true,
      pendingCommands: parsedBatch,
    };
  }

  return {
    reply: answer.reply,
    definition: res.definition,
    inverseBatch: res.inverseBatch,
    changes: res.changes,
    impact,
    lint: lintDefinition(res.definition).filter((i) => i.severity !== 'info'),
    requiresApproval: false,
  };
}
