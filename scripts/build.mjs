import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
await mkdir(new URL('../dist', import.meta.url), { recursive: true })

// 1. Host bundle (Node ESM, externalizes DSH peer dependencies and Node built-ins)
await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  define: {
    __DSH_CODEX_LINK_VERSION__: JSON.stringify(pkg.version),
  },
  external: [
    '@deepseek-ai/*',
    'node:*',
  ],
})

// Minimal host type declaration
await writeFile(
  new URL('../dist/index.d.ts', import.meta.url),
  `import type { Context } from '@deepseek-ai/cordis';\nexport declare const name = 'dsh-codex-link';\nexport declare const inject: readonly string[];\nexport declare function apply(ctx: Context, entryConfig?: Record<string, unknown>): void;\n`,
  'utf8',
)

// 2. Client bundle (DSH __ModuleLoader__ CJS wrapper, requires ONLY react & react-dom)
await build({
  entryPoints: ['src/client/index.tsx'],
  outfile: 'dist/client.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'transform',
  jsxFactory: 'React.createElement',
  jsxFragment: 'React.Fragment',
  define: {
    __DSH_CODEX_LINK_VERSION__: JSON.stringify(pkg.version),
  },
  external: ['react', 'react-dom'],
  banner: {
    js: 'window.__ModuleLoader__.load({ id: "dsh-codex-link", factory: (require) => { var module = { exports: {} }; var exports = module.exports;',
  },
  footer: {
    js: 'return module.exports; } });',
  },
})

console.log(`Built dsh-codex-link v${pkg.version} -> dist/index.js, dist/client.js`)
