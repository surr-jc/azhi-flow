import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copilotPackage, isRejectedRequest } from '../src/worker/harness-opencode.js';
import { detectCapabilities, opencodeVersion } from '../src/worker/capabilities.js';
import { DCP_PACKAGE, DCP_VERSION, dcpPlugin, opencodeBinary } from '../src/worker/tools.js';

/** The OpenCode pieces that run without a server; the adapter itself runs in opencode.test.ts. */
describe('OpenCode setup', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('reads the version OpenCode prints', () => {
    expect(opencodeVersion('1.18.34')).toBe('1.18.34');
    expect(opencodeVersion('opencode v2.1.4')).toBe('2.1.4');
    expect(opencodeVersion(undefined)).toBeUndefined();
  });

  it('pins the client and the program at the same version', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg.optionalDependencies['@opencode/cli']).toMatch(/^2\.\d+\.\d+$/);
    expect(pkg.optionalDependencies['@opencode/cli']).toBe(pkg.dependencies['@opencode/client']);
  });

  it('counts a 1.x program as no OpenCode at all', () => {
    const win = process.platform === 'win32';
    const fake = (version: string) => {
      const file = join(mkdtempSync(join(tmpdir(), 'azhi-oc-')), win ? 'opencode.cmd' : 'opencode');
      writeFileSync(file, win ? `@echo ${version}\r\n` : `#!/bin/sh\necho '${version}'\n`);
      chmodSync(file, 0o755);
      return file;
    };
    vi.stubEnv('AZHI_OPENCODE_BIN', fake('1.19.6'));
    const old = detectCapabilities();
    expect(old.runtimes.opencode).toBeUndefined();
    expect(old.executors).not.toContain('opencode');
    expect(old.features).not.toContain('opencode_2');
    vi.stubEnv('AZHI_OPENCODE_BIN', fake('opencode v2.6.7'));
    const now = detectCapabilities();
    expect(now.runtimes.opencode?.version).toBe('2.6.7');
    expect(now.features).toContain('opencode_2');
  });

  it('finds the platform binary npm installed, and prefers the AVX2 build over the baseline', () => {
    const modules = mkdtempSync(join(tmpdir(), 'azhi-modules-'));
    const env = { PATH: '' };
    expect(opencodeBinary(env, 'linux', 'x64', modules)).toBeUndefined();
    const pkg = (name: string, exe: string) => {
      const dir = join(modules, '@opencode', name, 'bin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, exe), '');
      return join(dir, exe);
    };
    const baseline = pkg('cli-windows-x64-baseline', 'opencode.exe');
    expect(opencodeBinary(env, 'win32', 'x64', modules)).toBe(baseline);
    const avx2 = pkg('cli-windows-x64', 'opencode.exe');
    expect(opencodeBinary(env, 'win32', 'x64', modules)).toBe(avx2);
    expect(opencodeBinary(env, 'linux', 'x64', modules)).toBeUndefined();
    expect(opencodeBinary(env, 'linux', 'arm64', modules)).toBeUndefined();
    expect(opencodeBinary({ ...env, AZHI_OPENCODE_BIN: '/opt/opencode2' }, 'linux', 'x64', modules)).toBe('/opt/opencode2');
  });

  it('skips the cli package placeholder an install without scripts leaves in bin', () => {
    const modules = mkdtempSync(join(tmpdir(), 'azhi-modules-'));
    const env = { PATH: '' };
    const put = (name: string) => {
      const dir = join(modules, '@opencode', name, 'bin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'opencode.exe'), '');
      return join(dir, 'opencode.exe');
    };
    const placeholder = put('cli');
    expect(opencodeBinary(env, 'win32', 'x64', modules)).toBe(placeholder);
    const real = put('cli-windows-x64');
    expect(opencodeBinary(env, 'win32', 'x64', modules)).toBe(real);
  });

  it("finds DCP's package folder only at the pinned version", () => {
    const tools = mkdtempSync(join(tmpdir(), 'azhi-tools-'));
    const root = join(tools, 'dcp', 'node_modules', ...DCP_PACKAGE.split('/'));
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'index.js'), '');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: DCP_VERSION }));
    expect(dcpPlugin({ AZHI_TOOLS_DIR: tools })).toEqual({ version: DCP_VERSION, path: join(root, 'dist', 'index.js'), dir: root });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.0.1' }));
    expect(dcpPlugin({ AZHI_TOOLS_DIR: tools })).toBeUndefined();
  });

  it('calls declared Copilot models through Chat Completions, and GPT-5 and later through Responses', () => {
    for (const m of ['review-model', 'claude-opus-5.5', 'gpt-4.1', 'gpt-5-mini']) expect(copilotPackage(m), m).toBe('@opencode/ai/providers/openai-compatible');
    for (const m of ['gpt-5.5', 'gpt-6-luna', 'grok-code']) expect(copilotPackage(m), m).toBe('@opencode/ai/providers/openai-compatible-responses');
  });

  it('treats a rejected request (400 invalid_request) as final, and auth, rate limits and server errors as before', () => {
    expect(isRejectedRequest({ type: 'AI.Error.InvalidRequest', status: 400 })).toBe(true);
    expect(isRejectedRequest({ type: 'unknown', status: 422 })).toBe(true);
    for (const status of [401, 403, 408, 429, 500, 502, 503]) expect(isRejectedRequest({ type: 'unknown', status })).toBe(false);
    expect(isRejectedRequest({ type: 'unknown' })).toBe(false);
  });
});
