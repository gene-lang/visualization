import { mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { build } from 'esbuild';

const project = path.resolve(import.meta.dirname, '..');
const gene = path.resolve(process.env.GENE_EXP_DIR ?? path.join(project, '../gene-exp'));
const generated = path.join(project, '.generated');
await mkdir(generated, { recursive: true });

function run(exe, args) {
  const result = spawnSync(exe, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run('make', ['-C', gene, 'gene']);
run(process.env.CC ?? 'cc', [
  '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-I', path.join(gene, 'include'),
  path.join(project, 'tools/inspect.c'), path.join(gene, 'build/libgene.a'),
  '-lsqlite3', '-lcurl', '-lpthread', '-lm', '-o', path.join(generated, 'gene-inspect'),
]);
await build({
  stdin: { contents: 'export * from "d3"', resolveDir: project },
  bundle: true, format: 'esm', minify: true, outfile: path.join(generated, 'd3.js'),
});
