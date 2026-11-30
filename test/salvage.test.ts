import { describe, expect, it } from 'vitest';
import { looseSubmitSchema, salvageLeakedParameters } from '../src/agents/gateway-mcp.js';

describe('salvageLeakedParameters', () => {
  it('recovers a parameter a model wrote inside the previous string', () => {
    const leaked = 'Found no issues.</summary>\n<parameter name="findings">[]</parameter>\n</invoke>\n';
    expect(salvageLeakedParameters({ summary: leaked, reviewer: 'security' })).toEqual({ summary: 'Found no issues.', reviewer: 'security', findings: [] });
    // The first attempt in the screenshot: markup cut off before the closing tags.
    expect(salvageLeakedParameters({ summary: 'ok.</summary>\n<parameter name="findings">[{"path":"a"}]', reviewer: 'x' })).toEqual({ summary: 'ok.', reviewer: 'x', findings: [{ path: 'a' }] });
  });
  it('leaves ordinary output alone and never overwrites a given field', () => {
    expect(salvageLeakedParameters({ summary: 'fine', findings: [] })).toBeUndefined();
    expect(salvageLeakedParameters({ summary: 'x</summary><parameter name="findings">[]</parameter>', findings: [{ a: 1 }] })).toEqual({ summary: 'x', findings: [{ a: 1 }] });
    expect(salvageLeakedParameters('text')).toBeUndefined();
  });
});

describe('looseSubmitSchema', () => {
  it('drops the top-level required list and states length limits in descriptions', () => {
    const schema = {
      type: 'object',
      required: ['summary', 'next_steps'],
      additionalProperties: false,
      properties: {
        summary: { type: 'string', maxLength: 1000, description: 'The review.' },
        next_steps: { type: 'array', items: { type: 'string', maxLength: 240 } },
        maxLength: { type: 'object', required: ['n'], properties: { n: { type: 'number' } } },
      },
    };
    const before = structuredClone(schema);
    expect(looseSubmitSchema(schema)).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: { type: 'string', description: 'The review. At most 1000 characters.' },
        next_steps: { type: 'array', items: { type: 'string', description: 'At most 240 characters.' } },
        maxLength: { type: 'object', required: ['n'], properties: { n: { type: 'number' } } },
      },
    });
    // The bridge validates against the original.
    expect(schema).toEqual(before);
  });
});
