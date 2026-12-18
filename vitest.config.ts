import { compile as compileSvelte, preprocess as preprocessSvelte } from 'svelte/compiler'
import { sveltePreprocess } from 'svelte-preprocess'
import { defineConfig } from 'vitest/config'

const preprocessor = sveltePreprocess()

export default defineConfig({
  plugins: [
    {
      name: 'parchment-svelte4-test',
      enforce: 'pre',
      async transform(code, id) {
        const cleanId = id.split('?', 1)[0]
        if (!cleanId.endsWith('.svelte')) {
          return null
        }
        const processed = await preprocessSvelte(code, preprocessor, { filename: cleanId })
        const compiled = compileSvelte(processed.code, {
          filename: cleanId,
          css: 'injected',
          dev: true,
        })
        return {
          code: compiled.js.code,
          map: compiled.js.map,
        }
      },
    },
  ],
  resolve: {
    conditions: ['svelte', 'browser', 'module', 'import', 'default'],
  },
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['src/nimi/**/*.test.ts'],
  },
})
