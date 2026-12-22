import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { JsonSchema } from '../web/src/api.js';
import { formValues, MAX_INPUT_FILE_BYTES, readTextFile, SchemaFields } from '../web/src/ui.js';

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

describe('attaching a file to an input', () => {
  const file = (bytes: BlobPart, name = 'spec.md') => new File([bytes], name);

  it('reads the whole text, UTF-8 or UTF-16', async () => {
    expect(await readTextFile(file('line one\nline two ✓'))).toBe('line one\nline two ✓');
    expect(await readTextFile(file(new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00])))).toBe('hi');
  });

  it('refuses what it cannot pass on whole', async () => {
    await expect(readTextFile(file('x'.repeat(MAX_INPUT_FILE_BYTES + 1)))).rejects.toThrow('the limit is 200 KB');
    await expect(readTextFile(file(new Uint8Array([0x89, 0x50, 0x4e, 0x47])))).rejects.toThrow('not a text file');
    await expect(readTextFile(file(new Uint8Array([0x61, 0x00])))).rejects.toThrow('not a text file');
    await expect(readTextFile(file(''))).rejects.toThrow('is empty');
  });

  it('is offered only on text and JSON fields that ask for it', () => {
    const asks = { contentMediaType: 'text/plain' };
    const mixed: JsonSchema = { type: 'object', properties: { spec: { type: 'string', ...asks }, data: { type: 'object', ...asks }, title: { type: 'string' }, count: { type: 'number', ...asks }, mode: { enum: ['a'], ...asks } } };
    const html = (files: boolean) => renderToStaticMarkup(createElement(SchemaFields, { schema: mixed, values: {}, onChange: () => {}, files }));
    expect(html(true).match(/type="file"/g)).toHaveLength(2);
    expect(html(false)).not.toContain('type="file"');
  });
});
