import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["main.ts"],
  bundle: true,
  banner: { js: "/*! FSync | SPDX-License-Identifier: GPL-3.0-only */" },
  external: ["obsidian"],
  format: "cjs",
  target: "es2020",
  outfile: "main.js",
  sourcemap: false,
});
