import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { JsonSchema } from '../web/src/api.js';
import { formValues, SchemaFields } from '../web/src/ui.js';

const schema: JsonSchema = {
  type: 'object',
  required: ['ack'],
  properties: {
    post: { type: 'boolean', default: true },
    force: { type: 'boolean', default: false },
    plain: { type: 'boolean' },
    ack: { type: 'boolean' },
  },
};
const box = (html: string, name: string) => new RegExp(`<input[^>]*id="f-${name}"[^>]*>`).exec(html)![0];
const render = (values: Record<string, boolean>) => renderToStaticMarkup(createElement(SchemaFields, { schema, values, onChange: () => {} }));

describe('yes/no inputs in a schema form', () => {
  it('shows an untouched box at its default', () => {
    const html = render({});
    expect(box(html, 'post')).toContain('checked');
    for (const name of ['force', 'plain', 'ack']) expect(box(html, name)).not.toContain('checked');
  });

  it('sends what an untouched box shows, and nothing for an optional one without a default', () => {
    expect(formValues(schema, {})).toEqual({ post: true, force: false, ack: false });
  });

  it('lets one click turn a default-on input off', () => {
    expect(box(render({ post: false }), 'post')).not.toContain('checked');
    expect(formValues(schema, { post: false }).post).toBe(false);
  });
});
