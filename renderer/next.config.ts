import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

/** Nextron runs Next from `renderer/`; `next` is installed in the parent package root. */
const rendererDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(rendererDir, "..");

const nextConfig: NextConfig = {
  output: "export",
  distDir: process.env.NODE_ENV === "production" ? "../app" : ".next",
  trailingSlash: true,
  images: {
    unoptimized: true,
  },
  // Turbopack otherwise resolves root to `renderer/` and panics: "Next.js package not found".
  turbopack: {
    root: projectRoot,
  },
  outputFileTracingRoot: projectRoot,
};

export default nextConfig;
