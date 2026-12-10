import { PLUNE_TOOLS } from '../../../mcp-tools/index.js';

/**
 * The rules of a caller who may do everything: every tool is named by its own name, so a rule of a family never
 * covers a destructive tool by accident. The tests of the tools themselves are about the tools, not about the gate:
 * the gate has its own tests (src/mcp-tools/__tests__/gate.test.ts).
 */
export const allowAll = {
  rules: PLUNE_TOOLS.map((tool) => ({ pattern: tool.name, decision: 'allow' as const })),
};
