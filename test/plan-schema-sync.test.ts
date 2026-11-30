import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The planner is validated against schemas/plan.json, which carries its own copy of the design. A field added to
 * design.json alone never reaches a run.
 */
describe.each(['ai-sdlc-v2', 'sdlc-lean', 'sdlc-universal'])('%s plan schema', (example) => {
  const read = (f: string) => JSON.parse(readFileSync(`examples/${example}/schemas/${f}`, 'utf8'));

  it('asks the planner for every design field, including decisions_made', () => {
    const design = read('design.json');
    const inline = read('plan.json').properties.design;
    expect(Object.keys(inline.properties)).toEqual(expect.arrayContaining(Object.keys(design.properties)));
    expect(inline.required).toEqual(expect.arrayContaining(design.required));
    expect(inline.properties.decisions_made).toEqual(design.properties.decisions_made);
  });
});
