import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig, type Plugin } from "vite";

function offlineShell(): Plugin {
  return {
    name: "chh-offline-shell",
    apply: "build",
    generateBundle(_, bundle) {
      const paths = [
        "/",
        "/manifest.webmanifest",
        "/icon-192.png",
        "/icon-512.png",
        ...Object.keys(bundle).filter((file) => file.startsWith("assets/")).map((file) => "/" + file)
      ];
      const hash = createHash("sha256").update(JSON.stringify(paths));
      for (const file of ["index.html", "public/manifest.webmanifest", "public/icon-192.png", "public/icon-512.png"]) {
        hash.update(readFileSync(new URL(file, import.meta.url)));
      }
      const version = hash.digest("hex").slice(0, 16);
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: [
          `const version = "chh-shell-${version}";`,
          `const shell = ${JSON.stringify(paths)};`,
          "self.addEventListener('install', event => {",
          "  event.waitUntil(caches.open(version).then(cache => cache.addAll(shell.map(path => new Request(path, { cache: 'reload', credentials: 'omit' })))));",
          "});",
          "self.addEventListener('activate', event => {",
          "  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('chh-shell-') && key !== version).map(key => caches.delete(key)))).then(() => self.clients.claim()));",
          "});",
          "self.addEventListener('message', event => {",
          "  if (event.data?.type === 'CHH_ACTIVATE') self.skipWaiting();",
          "});",
          "self.addEventListener('fetch', event => {",
          "  const url = new URL(event.request.url);",
          "  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !shell.includes(url.pathname) || url.search) return;",
          "  if (event.request.mode === 'navigate' && url.pathname === '/') {",
          "    event.respondWith(fetch(event.request).catch(async () => (await caches.open(version)).match('/')));",
          "  } else if (url.pathname !== '/') {",
          "    event.respondWith(caches.open(version).then(async cache => await cache.match(url.pathname) || fetch(event.request)));",
          "  }",
          "});"
        ].join("\n")
      });
    }
  };
}

const apiOrigin = "http://127.0.0.1:" + (process.env.CHH_PORT ?? "4780");

export default defineConfig({
  plugins: [svelte(), offlineShell()],
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": {
        target: apiOrigin,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (outgoing, incoming) => {
            // Keep V2's origin check intact for dev requests and reject browser cross-origin mutations.
            if (incoming.headers.origin === "http://" + incoming.headers.host) {
              outgoing.setHeader("origin", apiOrigin);
            }
          });
        }
      }
    }
  }
});
