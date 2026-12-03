import { defineConfig, type Plugin, type HtmlTagDescriptor } from "vite";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";

const proxyPort = Number(process.env.PROXY_PORT ?? 43111);
const PREVIEW_EMBED_CHECK_TIMEOUT_MS = 5000;

type PreviewEmbedCheckVerdict = "allowed" | "blocked" | "unknown";

function getRequestOrigin(req: { headers: { host?: string; origin?: string } }): string {
  if (req.headers.origin) return req.headers.origin;
  return `http://${req.headers.host ?? "localhost:5173"}`;
}

function extractFrameAncestorsDirective(cspHeader: string | null): string[] | null {
  if (!cspHeader) return null;

  const directive = cspHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => /^frame-ancestors(\s|$)/i.test(part));

  if (!directive) return null;
  return directive.replace(/^frame-ancestors\s*/i, "").split(/\s+/).filter(Boolean);
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  if (!pattern.startsWith("*.")) return hostname === pattern;
  const suffix = pattern.slice(2);
  return hostname === suffix || hostname.endsWith(`.${suffix}`);
}

function matchesFrameAncestorsSource(
  embedderOrigin: string,
  framedOrigin: string,
  source: string
): boolean {
  const normalizedSource = source.trim();
  if (!normalizedSource) return false;
  if (normalizedSource === "*") return true;
  if (normalizedSource === "'none'") return false;
  if (normalizedSource === "'self'") return embedderOrigin === framedOrigin;
  if (/^[a-z][a-z0-9+.-]*:$/i.test(normalizedSource)) {
    return new URL(embedderOrigin).protocol === normalizedSource;
  }

  try {
    const embedderUrl = new URL(embedderOrigin);
    const sourceUrl = new URL(normalizedSource.replace("://*.", "://placeholder."));

    if (sourceUrl.protocol !== embedderUrl.protocol) return false;
    if (sourceUrl.port && sourceUrl.port !== embedderUrl.port) return false;

    const sourceHost = normalizedSource.includes("://*.")
      ? normalizedSource.split("://")[1] ?? ""
      : sourceUrl.hostname;

    return hostMatchesPattern(embedderUrl.hostname, sourceHost);
  } catch {
    return false;
  }
}

function isBlockedByFrameAncestors(
  cspHeader: string | null,
  embedderOrigin: string,
  framedOrigin: string
): boolean {
  const sources = extractFrameAncestorsDirective(cspHeader);
  if (!sources || sources.length === 0) return false;
  return !sources.some((source) => matchesFrameAncestorsSource(embedderOrigin, framedOrigin, source));
}

function isBlockedByXFrameOptions(
  xFrameOptions: string | null,
  embedderOrigin: string,
  framedOrigin: string
): boolean {
  if (!xFrameOptions) return false;

  const normalized = xFrameOptions.trim().toLowerCase();
  if (normalized === "deny") return true;
  if (normalized === "sameorigin") return embedderOrigin !== framedOrigin;
  if (normalized.startsWith("allow-from ")) {
    const allowedOrigin = normalized.slice("allow-from ".length).trim();
    return allowedOrigin !== embedderOrigin.toLowerCase();
  }
  return false;
}

async function checkPreviewEmbeddable(
  rawUrl: string,
  embedderOrigin: string
): Promise<{ verdict: PreviewEmbedCheckVerdict; reason: string }> {
  const targetUrl = new URL(rawUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PREVIEW_EMBED_CHECK_TIMEOUT_MS);

  try {
    const response = await fetch(targetUrl.toString(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        Accept: "text/html,application/xhtml+xml",
      },
    });

    await response.body?.cancel().catch(() => {});

    const framedOrigin = new URL(response.url || targetUrl.toString()).origin;
    const cspHeader = response.headers.get("content-security-policy");
    if (isBlockedByFrameAncestors(cspHeader, embedderOrigin, framedOrigin)) {
      return { verdict: "blocked", reason: "csp-frame-ancestors" };
    }

    const xFrameOptions = response.headers.get("x-frame-options");
    if (isBlockedByXFrameOptions(xFrameOptions, embedderOrigin, framedOrigin)) {
      return { verdict: "blocked", reason: "x-frame-options" };
    }

    return { verdict: "allowed", reason: "allowed" };
  } catch {
    return { verdict: "unknown", reason: "network-error" };
  } finally {
    clearTimeout(timeout);
  }
}

function registerPreviewEmbedCheckMiddleware(
  middlewares: {
    use: (path: string, handler: (req: any, res: any, next: () => void) => void | Promise<void>) => void;
  }
): void {
  middlewares.use("/api/preview/embed-check", async (req, res, next) => {
    if (req.method !== "GET") {
      next();
      return;
    }

    try {
      const requestUrl = new URL(req.url ?? "", "http://localhost");
      const rawTarget = requestUrl.searchParams.get("url");
      if (!rawTarget) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ verdict: "unknown", reason: "missing-url" }));
        return;
      }

      const targetUrl = new URL(rawTarget);
      if (!/^https?:$/i.test(targetUrl.protocol)) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ verdict: "unknown", reason: "invalid-protocol" }));
        return;
      }

      const result = await checkPreviewEmbeddable(rawTarget, getRequestOrigin(req));
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ verdict: "unknown", reason: "invalid-url" }));
    }
  });
}

// Serve the widget's built dist files at /widget-dist/ so standalone examples
// can load the local IIFE build instead of the CDN version during development.
// During production builds, copies the files into the output directory.
function serveWidgetDist(): Plugin {
  const widgetDir = path.resolve(__dirname, "../../packages/widget");
  const distDir = path.join(widgetDir, "dist");
  // `index.global.js` lazy-loads its sibling chunks (`client-stream.js`,
  // `history-view.js`, ...) from URLs derived from its own `src`, so every
  // chunk `index-global.ts` registers must sit next to it in the production
  // output too. Read the list from that source so a new `siblingChunk(...)`
  // registration can't be forgotten here.
  const indexGlobalSource = fs.readFileSync(
    path.join(widgetDir, "src/index-global.ts"),
    "utf8",
  );
  const siblingChunks = [
    ...indexGlobalSource.matchAll(/siblingChunk\(\s*"([^"]+\.js)"/g),
  ].map((match) => match[1]);
  if (siblingChunks.length === 0) {
    throw new Error(
      "serve-widget-dist: no siblingChunk(...) registrations found in index-global.ts",
    );
  }
  const filesToCopy = [
    "widget.css",
    "index.global.js",
    "index.global.js.map",
    ...siblingChunks,
  ];

  return {
    name: "serve-widget-dist",
    configureServer(server) {
      server.middlewares.use("/widget-dist", (req, res, next) => {
        const filePath = path.join(distDir, req.url ?? "");
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath);
          const contentType =
            ext === ".js" ? "application/javascript" :
            ext === ".css" ? "text/css" :
            ext === ".map" ? "application/json" :
            "application/octet-stream";
          res.setHeader("Content-Type", contentType);
          res.setHeader("Access-Control-Allow-Origin", "*");
          // Dev only: never cache the locally-built widget assets, so a
          // `pnpm build` rebuild is reflected on the next reload (the theme
          // preview iframe pins /widget-dist/widget.css).
          res.setHeader("Cache-Control", "no-store");
          fs.createReadStream(filePath).pipe(res);
        } else {
          next();
        }
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use("/widget-dist", (req, res, next) => {
        const filePath = path.join(distDir, req.url ?? "");
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath);
          const contentType =
            ext === ".js" ? "application/javascript" :
            ext === ".css" ? "text/css" :
            ext === ".map" ? "application/json" :
            "application/octet-stream";
          res.setHeader("Content-Type", contentType);
          res.setHeader("Access-Control-Allow-Origin", "*");
          // Dev only: never cache the locally-built widget assets, so a
          // `pnpm build` rebuild is reflected on the next reload (the theme
          // preview iframe pins /widget-dist/widget.css).
          res.setHeader("Cache-Control", "no-store");
          fs.createReadStream(filePath).pipe(res);
        } else {
          next();
        }
      });
    },
    writeBundle(options) {
      // The showcase itself resolves `@runtypelabs/persona` from source, so a
      // build without the widget built (the e2e workflow's
      // `build:web-preview`) is legitimate: it just has no /widget-dist to
      // ship. Only the standalone examples need these files.
      if (!fs.existsSync(distDir)) {
        this.warn(
          `serve-widget-dist: ${distDir} does not exist; skipping /widget-dist (standalone examples need \`pnpm build:widget\` first)`,
        );
        return;
      }
      const outDir = options.dir ?? path.resolve(__dirname, "dist");
      const targetDir = path.join(outDir, "widget-dist");
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      for (const file of filesToCopy) {
        const src = path.join(distDir, file);
        if (!fs.existsSync(src)) {
          // A built dist missing a registered chunk is a broken deploy
          // (silently skipping is how `client-stream.js` went missing once):
          // fail the build instead.
          throw new Error(
            `serve-widget-dist: ${file} is missing from ${distDir}; rebuild @runtypelabs/persona`,
          );
        }
        fs.copyFileSync(src, path.join(targetDir, file));
      }
    },
  };
}

// Serve jspaint (the WebMCP Paint demo's embedded app) from the `jspaint` git
// dependency (runtypelabs/jspaint fork, pinned by SHA in package.json) instead
// of vendoring ~60MB of static files into the repo. jspaint is buildless, so
// serving its repo files verbatim is all it takes. Same-origin serving is
// load-bearing: the demo injects a bridge module into the iframe, which
// cross-origin embedding (e.g. the jspaint.app CDN) forbids.
//
// The mount path is CONTENT-VERSIONED: `/jspaint-<hash>/`, where the hash
// covers the pinned dependency spec and the bridge module. jspaint is ~70
// unbundled scripts/stylesheets per load (plus cursors, icons, localization),
// and under Vercel's default `max-age=14400, must-revalidate` every one of
// them re-validated against the origin on every visit — in production we
// measured 0 edge HITs across all 68 script/CSS requests, ~130ms each,
// serialised through jspaint's module waterfall. A path that changes whenever
// the content can change makes `Cache-Control: immutable` safe at every layer
// (browser, Cloudflare, Vercel edge): apps/web/vercel.json sets that header
// for `/jspaint-*/`, and this plugin mirrors it for `vite preview`. Bumping
// the jspaint pin or editing public/jspaint-bridge.mjs yields a new path, so
// stale caches can never serve a mismatched bridge/app pair.
const JSPAINT_BRIDGE_FILE = path.resolve(__dirname, "public/jspaint-bridge.mjs");
const JSPAINT_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function resolveJsPaint(): { dir: string; base: string } {
  // realpath dereferences the pnpm symlink so the containment check and the
  // recursive build copy both operate on the real package directory.
  const dir = fs.realpathSync(
    path.dirname(
      createRequire(import.meta.url).resolve("jspaint/package.json", {
        paths: [__dirname],
      })
    )
  );
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "package.json"), "utf8")
  ) as { dependencies?: Record<string, string> };
  const spec = pkg.dependencies?.jspaint ?? "";
  const version = createHash("sha256")
    .update(spec)
    .update("\0")
    .update(fs.readFileSync(JSPAINT_BRIDGE_FILE))
    .digest("hex")
    .slice(0, 12);
  return { dir, base: `/jspaint-${version}` };
}

const JSPAINT = resolveJsPaint();

// /bento/ is Bento Slides (examples/bento-slides), a separate app the site
// build writes into dist/bento as one self-contained file. In dev, build that
// file on the first visit (once per server start) and serve it, so the gallery
// link works without a second dev server. For HMR on Bento itself, run
// `pnpm --filter bento-slides dev`.
function serveBento(): Plugin {
  const file = path.resolve(__dirname, "dist/bento/index.html");
  let build: Promise<boolean> | null = null;
  const root = path.resolve(__dirname, "../..");
  const run = (filter: string, script: string) =>
    new Promise<boolean>((resolve) => {
      const child = spawn("pnpm", ["--filter", filter, script], { cwd: root, stdio: "inherit" });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    });
  // Bento imports the widget's built dist, which `pnpm dev` doesn't produce
  const widgetBuilt = () => fs.existsSync(path.join(root, "packages/widget/dist/index.js"));
  const ensureBuilt = () =>
    (build ??= (async () =>
      (widgetBuilt() || (await run("@runtypelabs/persona", "build"))) &&
      run("bento-slides", "build:web"))());
  return {
    name: "serve-bento",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        if (pathname === "/bento") {
          res.statusCode = 302;
          res.setHeader("Location", "/bento/");
          res.end();
          return;
        }
        if (pathname !== "/bento/" && pathname !== "/bento/index.html") return next();
        void ensureBuilt().then((ok) => {
          if (!ok || !fs.existsSync(file)) {
            build = null; // retry on the next visit
            res.statusCode = 500;
            res.end("Bento Slides failed to build: run `pnpm --filter bento-slides build:web`.");
            return;
          }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(fs.readFileSync(file));
        });
      });
    },
  };
}

function serveJsPaint(): Plugin {
  const { dir: jspaintDir, base } = JSPAINT;
  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".png": "image/png",
    ".gif": "image/gif",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json",
    ".mp3": "audio/mpeg",
    ".woff2": "font/woff2",
  };

  function resolveFile(rel: string): string | null {
    // The bridge lives in public/, not in the jspaint package, but is served
    // under the versioned base so its relative `./src/...` imports resolve to
    // the SAME module URLs jspaint's own <script type="module"> tags use
    // (module identity = shared live app state).
    if (rel === "/jspaint-bridge.mjs") return JSPAINT_BRIDGE_FILE;
    const filePath = path.join(jspaintDir, rel);
    // Containment check: never serve outside the package directory.
    if (!filePath.startsWith(jspaintDir + path.sep)) return null;
    return filePath;
  }

  function makeMiddleware(immutable: boolean) {
    return function middleware(req: any, res: any, next: () => void): void {
      const url = new URL(req.url ?? "/", "http://localhost");
      let rel = decodeURIComponent(url.pathname);
      if (rel === "" || rel === "/") rel = "/index.html";
      const filePath = resolveFile(rel);
      if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        res.setHeader(
          "Content-Type",
          MIME[path.extname(filePath)] ?? "application/octet-stream"
        );
        // The on-device litert-paint page is cross-origin isolated (COEP), and a
        // COEP document may only embed iframes whose own document ALSO sends
        // COEP — same-origin included. jspaint is fully self-contained
        // (same-origin subresources only), so `credentialless` is a no-op for it
        // standalone (webmcp-paint.html) and makes it embeddable on the isolated
        // page. Mirrored for production in apps/web/vercel.json.
        res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
        // Preview only: dev keeps the browser cache short so bridge edits show
        // up on reload (the hash is computed once per server start).
        if (immutable) {
          res.setHeader("Cache-Control", JSPAINT_IMMUTABLE_CACHE_CONTROL);
        }
        fs.createReadStream(filePath).pipe(res);
      } else {
        next();
      }
    };
  }

  return {
    name: "serve-jspaint",
    configureServer(server) {
      server.middlewares.use(base, makeMiddleware(false));
    },
    configurePreviewServer(server) {
      server.middlewares.use(base, makeMiddleware(true));
    },
    writeBundle(options) {
      const outDir = options.dir ?? path.resolve(__dirname, "dist");
      const target = path.join(outDir, base.slice(1));
      fs.cpSync(jspaintDir, target, { recursive: true });
      fs.copyFileSync(JSPAINT_BRIDGE_FILE, path.join(target, "jspaint-bridge.mjs"));
    },
  };
}

function llmsTxt(): Plugin {
  const llmsTxtPath = path.resolve(__dirname, "llms.txt");
  const repoDir = path.resolve(__dirname, "../..");
  const widgetDir = path.resolve(repoDir, "packages/widget");
  // Order matters: README first (overview), then the split reference docs,
  // then examples/integration guides, then the theme/token reference.
  // Keep in sync with packages/widget/docs/ and docs/.
  const widgetDocPaths = [
    "README.md",
    "docs/PROGRAMMATIC-CONTROL.md",
    "docs/UI-COMPONENTS.md",
    "docs/INSTALLATION-FRAMEWORKS.md",
    "docs/CONFIGURATION-REFERENCE.md",
    "docs/STREAM-PARSERS.md",
    "docs/MESSAGE-INJECTION.md",
    "docs/DYNAMIC-FORMS.md",
    "docs/CODE-GENERATOR.md",
    "THEME-CONFIG.md",
  ].map((p) => path.resolve(widgetDir, p));
  const integrationDocPaths = [
    "docs/webmcp-authoring.md",
    "docs/webmcp-without-runtype.md",
    "docs/durable-reconnect.md",
  ].map((p) => path.resolve(repoDir, p));
  const proxyDocPaths = [
    "packages/proxy/README.md",
  ].map((p) => path.resolve(repoDir, p));

  function buildLlmsTxt(): string {
    return fs.readFileSync(llmsTxtPath, "utf-8");
  }

  function buildLlmsFullTxt(): string {
    const overview = fs.readFileSync(llmsTxtPath, "utf-8");
    const widgetDocs = widgetDocPaths.map((p) => fs.readFileSync(p, "utf-8"));
    const integrationDocs = integrationDocPaths.map((p) => fs.readFileSync(p, "utf-8"));
    const proxyDocs = proxyDocPaths.map((p) => fs.readFileSync(p, "utf-8"));
    return [
      overview.replace(
        /^(> Full reference .*)$/m,
        "> This is the full reference. For the overview only, see https://persona-chat.dev/llms.txt"
      ),
      "",
      "---",
      "",
      "# Widget Configuration Reference",
      "",
      "The sections below are the complete widget documentation (initialization, programmatic control, UI components, config tables, parsers, message injection, dynamic forms, code generation, proxy setup, framework guides), integration guides, and the theme/token reference.",
      "",
      widgetDocs.join("\n\n---\n\n"),
      "",
      "---",
      "",
      "# Integration Guides",
      "",
      integrationDocs.join("\n\n---\n\n"),
      "",
      "---",
      "",
      "# Proxy Documentation",
      "",
      proxyDocs.join("\n\n---\n\n"),
    ].join("\n");
  }

  function serveMiddleware(middlewares: {
    use: (path: string, handler: (req: any, res: any) => void) => void;
  }): void {
    middlewares.use("/llms.txt", (_req, res) => {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(buildLlmsTxt());
    });
    middlewares.use("/llms-full.txt", (_req, res) => {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(buildLlmsFullTxt());
    });
  }

  return {
    name: "llms-txt",
    configureServer(server) {
      serveMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      serveMiddleware(server.middlewares);
    },
    writeBundle(options) {
      const outDir = options.dir ?? path.resolve(__dirname, "dist");
      fs.writeFileSync(path.join(outDir, "llms.txt"), buildLlmsTxt());
      fs.writeFileSync(path.join(outDir, "llms-full.txt"), buildLlmsFullTxt());
    },
  };
}

function previewEmbedCheck(): Plugin {
  return {
    name: "preview-embed-check",
    configureServer(server) {
      registerPreviewEmbedCheckMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      registerPreviewEmbedCheckMiddleware(server.middlewares);
    },
  };
}

// 1x1 transparent GIF served after an artificial delay. The artifact demo's
// "Add slow file" sample references it so the sandboxed preview's load event is
// held back by slow NETWORK (async, the main thread stays free). A CPU
// busy-wait cannot be used for this: when the sandboxed srcdoc frame shares the
// parent page's process, a synchronous wait freezes the page and the loading
// overlay's timers never fire. Dev/preview servers only; on static hosting the
// request 404s and the sample simply loads fast.
const SLOW_PIXEL_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64"
);
function demoSlowResource(): Plugin {
  const register = (middlewares: {
    use: (route: string, handler: (req: any, res: any) => void) => void;
  }) => {
    middlewares.use("/demo/slow-pixel.gif", (req, res) => {
      const query = (req.url ?? "").split("?")[1] ?? "";
      const ms = Math.min(
        15000,
        Math.max(0, Number(new URLSearchParams(query).get("ms")) || 3500)
      );
      setTimeout(() => {
        res.setHeader("Content-Type", "image/gif");
        // no-store so repeated "Add slow file" clicks stay slow instead of
        // hitting the browser cache.
        res.setHeader("Cache-Control", "no-store");
        res.end(SLOW_PIXEL_GIF);
      }, ms);
    });
  };
  return {
    name: "demo-slow-resource",
    configureServer(server) {
      register(server.middlewares);
    },
    configurePreviewServer(server) {
      register(server.middlewares);
    },
  };
}

// Font sets used by the shared stylesheets. Every surface now shares the
// homepage's editorial/terminal identity (Bitcount wordmark, Geist body, Syne
// headings, JetBrains Mono labels + code), so the gallery/demo (demo-shared.css)
// and misc (index.css) pages load the same families as home.css.
const HOME_FONTS_HREF =
  "https://fonts.googleapis.com/css2?family=Bitcount+Prop+Single:wght@100..900&family=Geist:wght@400;500&family=JetBrains+Mono:wght@200;400;500;700&family=Space+Grotesk:wght@400;500;700&family=Syne:wght@400;500;700;800&display=swap";

const GALLERY_FONTS_HREF = HOME_FONTS_HREF;

const SHARED_FONTS_HREF = HOME_FONTS_HREF;

// Load the gallery fonts via <link> in <head> rather than an `@import` inside the
// CSS. The browser only discovers an `@import` *after* the stylesheet downloads:// a serialized request with no preconnect: which delayed the web fonts enough to
// show a visible font-swap flash (FOUT) on first paint. Injecting preconnect +
// the stylesheet into <head> lets the fonts download in parallel and arrive far
// sooner. Pages that ship their own fonts (bakery, standalone) are left alone.
function galleryFonts(): Plugin {
  return {
    name: "gallery-fonts",
    transformIndexHtml(html) {
      const href = html.includes("demo-shared.css")
        ? GALLERY_FONTS_HREF
        : html.includes("src/home.css")
          ? HOME_FONTS_HREF
          : html.includes("src/index.css")
            ? SHARED_FONTS_HREF
            : null;
      if (!href) return;
      const tags: HtmlTagDescriptor[] = [
        {
          tag: "link",
          attrs: { rel: "preconnect", href: "https://fonts.googleapis.com" },
          injectTo: "head-prepend",
        },
        {
          tag: "link",
          attrs: { rel: "preconnect", href: "https://fonts.gstatic.com", crossorigin: true },
          injectTo: "head-prepend",
        },
        {
          tag: "link",
          attrs: { rel: "stylesheet", href },
          injectTo: "head-prepend",
        },
      ];
      return tags;
    },
  };
}

function commandPaletteEntry(): Plugin {
  return {
    name: "persona-command-palette-entry",
    transformIndexHtml(html) {
      if (html.includes("/src/command-palette-entry.ts")) return;
      const isHome = html.includes('src="/src/main.ts"') || html.includes("src/home.css");
      if (isHome) return;
      return [
        {
          tag: "script",
          attrs: { type: "module", src: "/src/command-palette-entry.ts" },
          injectTo: "body",
        },
      ] satisfies HtmlTagDescriptor[];
    },
  };
}

// The on-device LiteRT-LM demos (litert-slides.html, litert-paint.html) run
// Gemma 4 in a WASM runtime that needs SharedArrayBuffer — i.e. the page must
// be cross-origin isolated (COOP: same-origin + COEP). Without it the WASM
// falls back to a single thread and the first prefill takes minutes. Scope the
// headers to JUST those documents so the other demos' cross-origin iframe
// embeds keep working. COEP `credentialless` lets the cross-origin model
// (HuggingFace) + runtime (jsDelivr) loads succeed without needing CORP
// headers on them. (litert-paint additionally embeds the same-origin jspaint
// iframe, whose document must itself send COEP to be embeddable under a COEP
// parent — serveJsPaint below handles that.)
// NOTE: production (persona-chat.dev / Vercel) sends the same headers for
// these routes via apps/web/vercel.json — keep the two in sync.
const LITERT_ISOLATED_PATHS = new Set([
  "/litert-slides.html",
  "/litert-slides",
  "/litert-paint.html",
  "/litert-paint",
  "/litert-shop.html",
  "/litert-shop",
  "/litert-intake.html",
  "/litert-intake",
]);
function crossOriginIsolateLiteRt(): Plugin {
  const apply = (req: { url?: string }, res: { setHeader: (k: string, v: string) => void }, next: () => void): void => {
    const path = (req.url ?? "").split("?")[0];
    if (LITERT_ISOLATED_PATHS.has(path)) {
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
    }
    next();
  };
  return {
    name: "cross-origin-isolate-litert",
    configureServer(server) {
      server.middlewares.use(apply);
    },
    configurePreviewServer(server) {
      server.middlewares.use(apply);
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    // Versioned mount path of the embedded jspaint (see serveJsPaint).
    __JSPAINT_BASE__: JSON.stringify(JSPAINT.base),
  },
  plugins: [
    crossOriginIsolateLiteRt(),
    serveWidgetDist(),
    serveJsPaint(),
    serveBento(),
    llmsTxt(),
    previewEmbedCheck(),
    demoSlowResource(),
    galleryFonts(),
    commandPaletteEntry(),
  ],
  resolve: {
    alias: {
      "@runtypelabs/persona/theme-editor/preview": path.resolve(
        __dirname,
        "../../packages/widget/src/theme-editor-preview.ts"
      ),
      "@runtypelabs/persona/theme-editor": path.resolve(
        __dirname,
        "../../packages/widget/src/theme-editor"
      ),
      "@runtypelabs/persona/testing": path.resolve(
        __dirname,
        "../../packages/widget/src/testing"
      ),
      "@runtypelabs/persona/plugin-kit": path.resolve(
        __dirname,
        "../../packages/widget/src/plugin-kit"
      ),
      "@runtypelabs/persona/widget.css": path.resolve(
        __dirname,
        "../../packages/widget/src/styles/widget.css"
      ),
      "@runtypelabs/persona": path.resolve(
        __dirname,
        "../../packages/widget/src"
      ),
    }
  },
  build: {
    rollupOptions: {
      input: Object.fromEntries(
        Object.entries({
        main: path.resolve(__dirname, 'index.html'),
        advanced: path.resolve(__dirname, 'advanced.html'),
        'v5-preview': path.resolve(__dirname, 'v5-preview.html'),
        'style-migration': path.resolve(__dirname, 'style-migration.html'),
        'assistant-composers': path.resolve(__dirname, 'assistant-composers.html'),
        'embedded-host': path.resolve(__dirname, 'embedded-host.html'),
        'action-middleware': path.resolve(__dirname, 'action-middleware.html'),
        'dynamic-components': path.resolve(__dirname, 'dynamic-components.html'),
        'dynamic-form-fields': path.resolve(__dirname, 'dynamic-form-fields.html'),
        'artifact-display-preferences': path.resolve(__dirname, 'artifact-display-preferences.html'),
        theme: path.resolve(__dirname, 'theme.html'),
        products: path.resolve(__dirname, 'products.html'),
        'feedback-integration-demo': path.resolve(__dirname, 'feedback-integration-demo.html'),
        'client-token-demo': path.resolve(__dirname, 'client-token-demo.html'),
        'client-token-feedback-demo': path.resolve(__dirname, 'client-token-feedback-demo.html'),
        'docked-panel-demo': path.resolve(__dirname, 'docked-panel-demo.html'),
        'persistent-composer': path.resolve(__dirname, 'persistent-composer.html'),
        'analytics-agent-demo': path.resolve(__dirname, 'analytics-agent-demo.html'),
        // Agent demo
        'agent-demo': path.resolve(__dirname, 'agent-demo.html'),
        // Phone agent: PhoneLLM Mini receptionist with a live weather tool
        'phone-agent-demo': path.resolve(__dirname, 'phone-agent-demo.html'),
        // WebMCP: page-discovered tools
        'webmcp-demo': path.resolve(__dirname, 'webmcp-demo.html'),
        // WebMCP: calendar copilot (client-token mode)
        'webmcp-calendar': path.resolve(__dirname, 'webmcp-calendar.html'),
        // WebMCP: UI SDK agent bridge (generic snapshot/query/act tools, no page-authored tools)
        'webmcp-ui-sdk': path.resolve(__dirname, 'webmcp-ui-sdk.html'),
        // WebMCP: slide-deck editor (dynamic tool sets, selection context)
        'webmcp-slides': path.resolve(__dirname, 'webmcp-slides.html'),
        // WebMCP: same slide editor, driven by Gemma 4 on-device (LiteRT-LM/WebGPU)
        'litert-slides': path.resolve(__dirname, 'litert-slides.html'),
        // WebMCP: Paint Pal (drives an embedded jspaint; image snapshot loop)
        'webmcp-paint': path.resolve(__dirname, 'webmcp-paint.html'),
        // WebMCP: same Paint Pal, driven by Gemma 4 on-device (LiteRT-LM/WebGPU)
        'litert-paint': path.resolve(__dirname, 'litert-paint.html'),
        // WebMCP: faceted storefront filters, driven by Gemma 4 on-device
        'litert-shop': path.resolve(__dirname, 'litert-shop.html'),
        // WebMCP: voice/paste intake form copilot, driven by Gemma 4 on-device
        'litert-intake': path.resolve(__dirname, 'litert-intake.html'),
        // WebMCP — Skylark Air (multi-step booking form; array-of-arrays seat map)
        'webmcp-flights': path.resolve(__dirname, 'webmcp-flights.html'),
        // Bakery demo pages
        'bakery': path.resolve(__dirname, 'bakery.html'),
        'bakery-story': path.resolve(__dirname, 'bakery-story.html'),
        'bakery-locations': path.resolve(__dirname, 'bakery-locations.html'),
        'bakery-goods': path.resolve(__dirname, 'bakery-goods.html'),
        'bakery-services': path.resolve(__dirname, 'bakery-services.html'),
        // Approval demo
        'attachments-demo': path.resolve(__dirname, 'attachments-demo.html'),
        'context-mentions-demo': path.resolve(__dirname, 'context-mentions-demo.html'),
        'slash-commands-demo': path.resolve(__dirname, 'slash-commands-demo.html'),
        'approval-demo': path.resolve(__dirname, 'approval-demo.html'),
        // Focus input demo
        'focus-input-demo': path.resolve(__dirname, 'focus-input-demo.html'),
        // Select-to-explain selection toolbar (setQuote + submitMessage)
        'selection-explain-demo': path.resolve(__dirname, 'selection-explain-demo.html'),
        // Optional smart-dom-reader page-context provider (shadow DOM / iframes)
        'smart-dom-reader-demo': path.resolve(__dirname, 'smart-dom-reader-demo.html'),
        'event-stream-testing': path.resolve(__dirname, 'event-stream-testing.html'),
        'artifact-demo': path.resolve(__dirname, 'artifact-demo.html'),
        'fullscreen-assistant-demo': path.resolve(__dirname, 'fullscreen-assistant-demo.html'),
        'launcher-demo': path.resolve(__dirname, 'launcher-demo.html'),
        'custom-loading-indicator': path.resolve(__dirname, 'custom-loading-indicator.html'),
        'suggestions-demo': path.resolve(__dirname, 'suggestions-demo.html'),
        'suggestion-recreations': path.resolve(__dirname, 'suggestion-recreations.html'),
        // Welcome-state plugin blueprints (renderWelcome / renderComposer hooks)
        'help-search-demo': path.resolve(__dirname, 'help-search-demo.html'),
        'pre-chat-demo': path.resolve(__dirname, 'pre-chat-demo.html'),
        'home-screen-demo': path.resolve(__dirname, 'home-screen-demo.html'),
        // Conversation history: Messages states + live staging mode
        'history-demo': path.resolve(__dirname, 'history-demo.html'),
        // Internal fixture for the Playwright history suite (e2e/); not in examples-nav.
        'history-e2e': path.resolve(__dirname, 'history-e2e.html'),
        // Internal fixture for the Playwright full-duplex voice suite (e2e/); not in examples-nav.
        'voice-e2e': path.resolve(__dirname, 'voice-e2e.html'),
        'realtime-mpa': path.resolve(__dirname, 'realtime-mpa.html'),
        'realtime-mpa-next': path.resolve(__dirname, 'realtime-mpa-next.html'),
        'realtime-compare': path.resolve(__dirname, 'realtime-compare.html'),
        // Internal keyless fixture for the agent verification skill (.claude/skills/verify); not in examples-nav.
        verify: path.resolve(__dirname, 'verify.html'),
        'composer-actions-demo': path.resolve(__dirname, 'composer-actions-demo.html'),
        'composer-suite': path.resolve(__dirname, 'composer-suite.html'),
        'tool-loading-demo': path.resolve(__dirname, 'tool-loading-demo.html'),
        'stream-animations-demo': path.resolve(__dirname, 'stream-animations-demo.html'),
        'streaming-table-demo': path.resolve(__dirname, 'streaming-table-demo.html'),
        'ask-user-question-demo': path.resolve(__dirname, 'ask-user-question-demo.html'),
        'voice-integration-demo': path.resolve(__dirname, 'voice-integration-demo.html'),
        'custom-voice-provider-demo': path.resolve(__dirname, 'custom-voice-provider-demo.html'),
        'voice-navigation-demo': path.resolve(__dirname, 'voice-navigation-demo.html'),
        'server-tts-demo': path.resolve(__dirname, 'server-tts-demo.html'),
        'autoscroll-stress-test': path.resolve(__dirname, 'autoscroll-stress-test.html'),
        'scroll-engineering': path.resolve(__dirname, 'scroll-engineering.html'),
        // Standalone (CDN / Copy-Paste) pages
        'standalone/shopify': path.resolve(__dirname, 'standalone/shopify.html'),
        'standalone/example-shop': path.resolve(__dirname, 'standalone/example-shop.html'),
        'standalone/example-shop-metadata': path.resolve(__dirname, 'standalone/example-shop-metadata.html'),
        'standalone/example-shop-installer': path.resolve(__dirname, 'standalone/example-shop-installer.html'),
        'standalone/example-shop-installer-voice-metadata': path.resolve(__dirname, 'standalone/example-shop-installer-voice-metadata.html'),
        'standalone/sample': path.resolve(__dirname, 'standalone/sample.html'),
        'standalone/preview-mode': path.resolve(__dirname, 'standalone/preview-mode.html'),
        'standalone/lifecycle-events': path.resolve(__dirname, 'standalone/lifecycle-events.html'),
      }).filter(([, entryPath]) => fs.existsSync(entryPath))
      )
    }
  },
  server: {
    port: 5173,
    proxy: {
      // Wildcard: forward all /api/chat/* and /api/checkout/* to the proxy
      // This prevents 404s when new demo endpoints are added
      "^/api/chat/.*": `http://localhost:${proxyPort}`,
      "^/api/checkout/.*": `http://localhost:${proxyPort}`,
      "/api/checkout": `http://localhost:${proxyPort}`,
      "/form": `http://localhost:${proxyPort}`
    }
  }
});
