// Local server: `npm run dev` (real eBird data via /api, needs EBIRD_API_KEY in .env)
// or `npm run demo` (fake data, no API key needed; open /?demo).
// Serves the project folder plus the /api functions, with a minimal stand-in for
// Vercel's req.query / res.status().json() helpers.
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

if (fs.existsSync(path.join(ROOT, ".env"))) process.loadEnvFile(path.join(ROOT, ".env"));
const API_ENABLED = Boolean(process.env.EBIRD_API_KEY);

function vercelResponse(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body));
    return res;
  };
  return res;
}

async function serveApi(req, res, url) {
  const name = url.pathname.slice("/api/".length);
  const file = path.join(ROOT, "api", `${name}.js`);
  if (!/^[a-z]+$/.test(name) || !fs.existsSync(file)) {
    res.writeHead(404).end("Not found");
    return;
  }
  const { default: handler } = await import(pathToFileURL(file).href);
  req.query = Object.fromEntries(url.searchParams);
  const started = Date.now();
  await handler(req, vercelResponse(res));
  console.log(`${res.statusCode} ${url.pathname}${url.search} ${Date.now() - started}ms`);
}

function serveStatic(req, res, url) {
  const urlPath = decodeURIComponent(url.pathname);
  const filePath = path.join(ROOT, urlPath === "/" ? "index.html" : urlPath);

  // Stay inside the project folder, and never serve secrets or the list exports
  const base = path.basename(filePath);
  if (!filePath.startsWith(ROOT + path.sep) || base.startsWith(".env") || base.endsWith(".csv")) {
    res.writeHead(403).end("Forbidden");
    return;
  }

  fs.readFile(filePath, (err, body) => {
    if (err) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(body);
  });
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      if (!API_ENABLED) {
        res.writeHead(503, { "Content-Type": "application/json" })
          .end(JSON.stringify({ error: "EBIRD_API_KEY not set; use /?demo" }));
        return;
      }
      serveApi(req, res, url).catch((err) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500).end(String(err));
      });
      return;
    }
    serveStatic(req, res, url);
  })
  .listen(PORT, () => {
    if (API_ENABLED) console.log(`Real eBird data:  http://localhost:${PORT}/`);
    console.log(`Demo data:        http://localhost:${PORT}/?demo`);
    console.log(`Demo, rate limit: http://localhost:${PORT}/?demo=ratelimit`);
  });
