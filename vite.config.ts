import { defineConfig } from 'vite';

// Spotify only accepts loopback *IP* redirect URIs for local dev (not "localhost"),
// so the dev server is pinned to 127.0.0.1:5173.
export default defineConfig({
  // Set by the GitHub Pages workflow (e.g. /disc-player/); '/' everywhere else.
  base: process.env.BASE_PATH ?? '/',
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: 5173, strictPort: true },
});
