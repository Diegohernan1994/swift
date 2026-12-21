import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';

export default defineConfig({
  site: 'https://swiftadsolutions.com',
  adapter: cloudflare({ imageService: 'passthrough' }),
  devToolbar: { enabled: false },
  security: {
    allowedDomains: [
      { hostname: '127.0.0.1', protocol: 'http' },
      { hostname: 'localhost', protocol: 'http' },
      { hostname: 'swiftadsolutions.com', protocol: 'https' },
      { hostname: 'swift.gdtwo.com', protocol: 'https' },
      { hostname: '**.pages.dev', protocol: 'https' },
      { hostname: '**.workers.dev', protocol: 'https' },
    ],
  },
  vite: {
    server: {
      fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.swift-inbox/**'] },
      watch: { ignored: ['**/.swift-inbox/**'] },
    },
  },
});
