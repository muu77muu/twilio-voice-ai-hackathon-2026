// Bundles each Lambda handler into dist/<name>/index.mjs.
// The AWS SDK v3 is provided by the Lambda Node.js runtime, so it is kept external.
import { build } from "esbuild";
import { rmSync, mkdirSync } from "node:fs";

const handlers = [
  "voice",
  "relayAction",
  "smsIncoming",
  "wsConnect",
  "wsDisconnect",
  "wsMessage",
  "dashboard",
  "verifyCall",
];

rmSync("dist", { recursive: true, force: true });

for (const name of handlers) {
  mkdirSync(`dist/${name}`, { recursive: true });
  await build({
    entryPoints: [`src/handlers/${name}.ts`],
    outfile: `dist/${name}/index.mjs`,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    minify: true,
    sourcemap: false,
    external: ["@aws-sdk/*"],
    // Some CJS deps call require(); provide it in the ESM bundle.
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    logLevel: "warning",
  });
  console.log(`built ${name}`);
}
