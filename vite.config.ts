import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite'
import esbuild from 'esbuild'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile as compileSvelte, preprocess as preprocessSvelte } from 'svelte/compiler'
import { sveltePreprocess } from 'svelte-preprocess'
import { defineConfig, type Plugin } from 'vite'

const repoRoot = path.dirname(fileURLToPath(import.meta.url))
const enginesCacheDir = path.resolve(repoRoot, '.vite', 'parchment-engines')
const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  version?: string
}

const EMGLKEN_ENGINES: Record<string, string> = {
  bocfel: 'node_modules/emglken/build/bocfel.*',
  git: 'node_modules/emglken/build/git.*',
  glulxe: 'node_modules/emglken/build/glulxe.*',
  hugo: 'node_modules/emglken/build/hugo.*',
  scare: 'node_modules/emglken/build/scare.*',
  tads: 'node_modules/emglken/build/tads.*',
}

const EMSCRIPTEN_ENV_LINES = [
  'var ENVIRONMENT_IS_WEB = typeof window == "object"',
  'var ENVIRONMENT_IS_WORKER = typeof importScripts == "function"',
  'var ENVIRONMENT_IS_NODE = typeof process == "object" && typeof process.versions == "object" && typeof process.versions.node == "string" && process.type != "renderer"',
  'var ENVIRONMENT_IS_WEB = !!globalThis.window',
  'var ENVIRONMENT_IS_WORKER = !!globalThis.WorkerGlobalScope',
  'var ENVIRONMENT_IS_NODE = globalThis.process?.versions?.node && globalThis.process?.type != "renderer"',
]

let builtEnginesPromise: Promise<void> | null = null

async function ensureEmglkenEnginesBuilt(): Promise<void> {
  if (!builtEnginesPromise) {
    builtEnginesPromise = (async () => {
      await fs.mkdir(enginesCacheDir, { recursive: true })
      const entryPoints: Record<string, string> = {}
      for (const [name, pattern] of Object.entries(EMGLKEN_ENGINES)) {
        const base = pattern.replace(/\.\*$/, '')
        entryPoints[name] = path.resolve(repoRoot, `${base}.js`)
      }

      await esbuild.build({
        absWorkingDir: repoRoot,
        bundle: true,
        define: {
          ENVIRONMENT_IS_NODE: 'false',
          ENVIRONMENT_IS_WEB: 'true',
          ENVIRONMENT_IS_WORKER: 'false',
        },
        entryPoints,
        format: 'esm',
        minify: true,
        outdir: enginesCacheDir,
        plugins: [
          {
            name: 'EmglkenEnvironmentRemover',
            setup(build) {
              build.onLoad({ filter: /emglken[\\/]build[\\/][-\w]+\.js$/ }, async (args) => {
                let code = await fs.readFile(args.path, 'utf8')
                for (const line of EMSCRIPTEN_ENV_LINES) {
                  code = code.replace(line, '')
                }
                return { contents: code }
              })
            },
          },
        ],
      })

      for (const [name, pattern] of Object.entries(EMGLKEN_ENGINES)) {
        const base = pattern.replace(/\.\*$/, '')
        const wasmSrc = path.resolve(repoRoot, `${base}.wasm`)
        const wasmDest = path.join(enginesCacheDir, `${name}.wasm`)
        await fs.copyFile(wasmSrc, wasmDest)
      }
    })()
  }
  return builtEnginesPromise
}

/**
 * Compiles Svelte 4 single-file components cleanly under Vite 8 using the
 * repository's pinned `svelte@4` compiler + `svelte-preprocess`.
 */
function svelte4VitePlugin(): Plugin {
  const preprocessor = sveltePreprocess()
  let isServe = false

  return {
    name: 'parchment-svelte4',
    enforce: 'pre',
    configResolved(config) {
      isServe = config.command === 'serve'
    },
    async transform(code, id) {
      const cleanId = id.split('?', 1)[0]
      if (!cleanId.endsWith('.svelte')) {
        return null
      }

      const processed = await preprocessSvelte(code, preprocessor, { filename: cleanId })
      const compiled = compileSvelte(processed.code, {
        filename: cleanId,
        css: 'injected',
        dev: isServe,
      })

      return {
        code: compiled.js.code,
        map: compiled.js.map,
      }
    },
  }
}

/**
 * Builds and serves/emits Parchment's 6 browser-ready Emglken WASM interpreter
 * engines (`bocfel`, `git`, `glulxe`, `hugo`, `scare`, `tads`).
 *
 * Emits via `generateBundle` so engines are always present in the bundle output
 * BEFORE `writeBundle` / `packHostedWeb` runs.
 */
function parchmentEnginesPlugin(enginesRelDir: string): Plugin {
  return {
    name: 'parchment-emglken-engines',
    async buildStart() {
      await ensureEmglkenEnginesBuilt()
    },
    configureServer(server) {
      server.middlewares.use('/engines', async (req, res, next) => {
        const rawPath = (req.url ?? '').split('?', 1)[0].replace(/^\/+/, '')
        if (!rawPath || rawPath.includes('..') || rawPath.includes('/') || rawPath.includes('\\')) {
          return next()
        }
        try {
          await ensureEmglkenEnginesBuilt()
          const filePath = path.join(enginesCacheDir, rawPath)
          const data = await fs.readFile(filePath)
          if (rawPath.endsWith('.js')) {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
          }
          else if (rawPath.endsWith('.wasm')) {
            res.setHeader('Content-Type', 'application/wasm')
          }
          res.setHeader('Cache-Control', 'no-cache')
          res.statusCode = 200
          res.end(data)
        }
        catch {
          next()
        }
      })
    },
    async generateBundle() {
      await ensureEmglkenEnginesBuilt()
      const normalizedRelDir = enginesRelDir.replace(/^\/+|\/+$/g, '')
      const files = await fs.readdir(enginesCacheDir)
      for (const file of files) {
        if (file.endsWith('.js') || file.endsWith('.wasm')) {
          const source = await fs.readFile(path.join(enginesCacheDir, file))
          this.emitFile({
            type: 'asset',
            fileName: `${normalizedRelDir}/${file}`,
            source,
          })
        }
      }
    },
  }
}

export default defineConfig(({ command, mode }) => {
  const isWebRelease = mode === 'web-release'
  const isWebCarrier = mode === 'web' || isWebRelease || process.env.NIMI_APP_CARRIER === 'web'
  const outDir = path.resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer')
  const releaseVersion =
    process.env.NIMI_WEB_VERSION?.trim() || rootPkg.version?.trim() || '0.0.0'
  const enginesRelDir = isWebRelease ? `_releases/${releaseVersion}/engines` : 'engines'
  const enginesRuntimePath =
    command === 'serve'
      ? '/engines/'
      : isWebRelease
        ? `/_releases/${releaseVersion}/engines/`
        : isWebCarrier
          ? '/engines/'
          : './engines/'

  return {
    base: isWebCarrier ? '/' : './',
    assetsInclude: ['**/*.z5'],
    plugins: [
      nimiAppVitePlugin({
        root: repoRoot,
        ...(isWebRelease ? { release: true } : {}),
        ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
      }),
      svelte4VitePlugin(),
      parchmentEnginesPlugin(enginesRelDir),
    ],
    define: {
      'import.meta.env.VITE_NIMI_MODE': JSON.stringify('1'),
      __PARCHMENT_ENGINES_PATH__: JSON.stringify(enginesRuntimePath),
    },
    resolve: {
      conditions: ['svelte', 'browser', 'module', 'import', 'default'],
    },
    server: {
      host: '127.0.0.1',
      port: 4409,
      strictPort: true,
    },
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: false,
      minify: true,
    },
  }
})
