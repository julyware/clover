import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileService } from './file-service.js';

describe('FileService', () => {
  const roots: string[] = [];

  async function makeRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'clover-search-'));
    roots.push(root);
    return root;
  }

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('finds matches and skips ignored and binary files', async () => {
    const root = await makeRoot();
    await writeFile(join(root, 'a.ts'), 'const foo = 1;\nlet foo2 = 2;\n');
    await writeFile(join(root, 'b.md'), 'FOO\n');
    await mkdir(join(root, 'node_modules'));
    await writeFile(join(root, 'node_modules', 'c.ts'), 'foo\n');
    await writeFile(join(root, 'image.png'), Buffer.from('foo\0bar'));

    const service = new FileService(false);
    const response = await service.handle({
      type: 'file-request',
      action: 'search',
      path: root,
      search: { query: 'foo' },
    });

    expect(response.success).toBe(true);
    const files = response.data.files as Array<any>;
    expect(files).toHaveLength(2);
    expect(response.data.matchCount).toBe(3);
    expect(response.data.truncated).toBe(false);

    const source = files.find(file => file.relativePath === 'a.ts');
    expect(source.matches).toHaveLength(2);
    expect(source.matches[0]).toMatchObject({ line: 1, column: 7, length: 3 });
  });

  it('respects include filters and reports invalid regular expressions', async () => {
    const root = await makeRoot();
    await writeFile(join(root, 'a.ts'), 'foo\n');
    await writeFile(join(root, 'b.md'), 'foo\n');

    const service = new FileService(false);
    const filtered = await service.handle({
      type: 'file-request',
      action: 'search',
      path: root,
      search: { query: 'foo', include: ['*.ts'] },
    });

    expect(filtered.success).toBe(true);
    const files = filtered.data.files as Array<any>;
    expect(files).toHaveLength(1);
    expect(files[0].relativePath).toBe('a.ts');

    const invalid = await service.handle({
      type: 'file-request',
      action: 'search',
      path: root,
      search: { query: '(', regex: true },
    });
    expect(invalid.success).toBe(false);
    expect(invalid.message).toContain('Invalid regular expression');
  });

  it('lists hidden entries only when showHidden is set', async () => {
    const root = await makeRoot();
    await writeFile(join(root, 'visible.txt'), 'x');
    await mkdir(join(root, '.hidden'));
    await writeFile(join(root, '.dotfile'), 'd');

    const service = new FileService(false);
    const scan = (showHidden?: boolean) => service.handle({
      type: 'file-request',
      action: 'scan',
      path: root,
      depth: 1,
      showHidden,
    });

    const normal = await scan();
    expect(normal.success).toBe(true);
    expect(normal.data.children.map((child: any) => child.name)).toEqual(['visible.txt']);

    const shown = await scan(true);
    expect(shown.success).toBe(true);
    const names = shown.data.children.map((child: any) => child.name);
    expect(names).toContain('.hidden');
    expect(names).toContain('.dotfile');
  });
});
