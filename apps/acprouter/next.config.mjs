import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workspaceRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // The Docker image needs only the standalone server and its traced dependencies.
  output: "standalone",
  turbopack: {
    root: workspaceRoot,
  },
  devIndicators: false,
  transpilePackages: ["@acprouter/contract", "@acprouter/core"],
  // PGlite locates its WASM/data files relative to import.meta.url at runtime.
  // Bundling it rewrites that URL and breaks the compiled database path.
  serverExternalPackages: ["@electric-sql/pglite"],
};

export default config;
