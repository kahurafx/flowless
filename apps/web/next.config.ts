import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// Env lives in the repo-root .env, shared with packages/db scripts. Next only reads
// apps/web/.env*, and @next/env's loadEnvConfig is a no-op once Next has run it.
// loadEnvFile never overrides variables that are already set; CI has no .env file.
try {
  process.loadEnvFile(new URL("../../.env", import.meta.url));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

// MapLibre's worker is served as a plain file (the map code sets its URL): bundling it is unreliable
// under Turbopack. Copying here keeps it in step with the installed version for dev, build and start.
{
  const dist = join(dirname(createRequire(import.meta.url).resolve("maplibre-gl/package.json")), "dist");
  const target = fileURLToPath(new URL("./public/maplibre/", import.meta.url));
  mkdirSync(target, { recursive: true });
  for (const file of ["maplibre-gl-worker.mjs", "maplibre-gl-shared.mjs"]) copyFileSync(join(dist, file), join(target, file));
}

// Customer portal headers. Next's bootstrap and the theme script are inline, and a per-request nonce
// would make every page dynamic, so scripts and styles allow 'unsafe-inline' (no eval outside dev).
// Photos go straight to object storage with a presigned PUT, hence https: in connect-src.
const portalCsp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' https:${process.env.NODE_ENV === "development" ? " ws: http:" : ""}`,
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // `next dev` prints each server action's arguments to the terminal by default, which would
  // include passwords (the temporary one on Settings -> Team).
  logging: { serverFunctions: false },
  // /exceptions is the summary; its old deep links (?type=, ?age=, ?owner=) land on the filtered grid.
  // Next passes the query through to the destination.
  async redirects() {
    return ["type", "age", "owner", "module"].map((key) => ({
      source: "/exceptions",
      has: [{ type: "query" as const, key }],
      destination: "/exceptions/queue",
      permanent: false,
    }));
  },
  // pdfkit reads its font metrics from its own folder, so it is loaded from node_modules, not bundled.
  serverExternalPackages: ["pdfkit"],
  async headers() {
    return [
      {
        source: "/portal/:path*",
        headers: [
          { key: "Content-Security-Policy", value: portalCsp },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
      // The browser's PDF viewer is a plugin with its own scripts and styles, which the page policy above
      // would block; a PDF only needs to stay out of frames. The later entry wins.
      {
        source: "/portal/:path*/pdf",
        headers: [{ key: "Content-Security-Policy", value: "frame-ancestors 'none'" }],
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
