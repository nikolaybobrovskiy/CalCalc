import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'

// The API version this bundle is built for; it must match ApiVersion.Current on the server.
const API_VERSION = 7

export default defineConfig({
  plugins: [
    vue(),
    VitePWA({
      // The user is asked before a new version takes over (see App.vue).
      registerType: 'prompt',
      includeAssets: ['icons/apple-touch-icon.png'],
      manifest: {
        name: 'CalCalc',
        short_name: 'CalCalc',
        description: 'Personal calorie and macro log',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        theme_color: '#2f7d4f',
        background_color: '#ffffff',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // The app shell, including the barcode reader's .wasm (code, about 0.95 MB), so that a scan
        // of an own food works offline even on a device that never scanned online.
        globPatterns: ['**/*.{js,css,html,wasm}'],
        // App shell only: API calls always go to the network, nothing is cached at runtime.
        navigateFallbackDenylist: [/^\/api/],
        runtimeCaching: [],
      },
    }),
  ],
  define: {
    __API_VERSION__: JSON.stringify(API_VERSION),
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: '../src/CalCalc.Server/wwwroot',
    emptyOutDir: true,
  },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:5180',
    },
  },
  test: {
    environment: 'jsdom',
    // Keep raw CSS contract imports intact; ordinary component CSS stays disabled in jsdom.
    css: { include: [/\?raw$/] },
    setupFiles: ['./src/testSetup.ts'],
    include: ['src/**/*.spec.ts'],
  },
})
