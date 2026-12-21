import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://swiftadsolutions.com',
  output: 'static',
  devToolbar: { enabled: false },
  vite: {
    server: {
      fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.swift-inbox/**'] },
      watch: { ignored: ['**/.swift-inbox/**'] },
    },
  },
});
