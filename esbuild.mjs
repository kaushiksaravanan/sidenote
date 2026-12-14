import { readFile, writeFile } from 'node:fs/promises';
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').Plugin} */
const esbuildProblemMatcherPlugin = {
  name: 'esbuild-problem-matcher',
  setup(build) {
    build.onStart(() => {
      console.log('[watch] build started');
    });
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        if (location) {
          console.error(`    ${location.file}:${location.line}:${location.column}:`);
        }
      });
      console.log('[watch] build finished');
    });
  },
};

async function main() {
  const ctx = await esbuild.context({
    entryPoints: ['src/extension.ts'],
    bundle: true,
    format: 'cjs',
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: 'node',
    outfile: 'dist/extension.js',
    external: ['vscode'],
    logLevel: 'silent',
    plugins: [esbuildProblemMatcherPlugin],
  });

  if (watch) {
    await ctx.watch();
    return;
  }

  await ctx.rebuild();
  await ctx.dispose();
  // The VSIX bundles the compiler and tokenizer, so ship their notices too.
  const licenses = ['typescript/LICENSE.txt', 'typescript/ThirdPartyNoticeText.txt', 'gpt-tokenizer/LICENSE'];
  const notices = await Promise.all(licenses.map(async (file) =>
    file + '\n\n' + await readFile(new URL('./node_modules/' + file, import.meta.url), 'utf8')));
  await writeFile(new URL('./dist/THIRD-PARTY.txt', import.meta.url), notices.join('\n\n'));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
