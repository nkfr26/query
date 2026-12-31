import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { chromium } from "playwright";

const docsDir = path.resolve(import.meta.dirname, "..", "docs");
const publicDir = path.join(docsDir, "public");
const requireFromDocs = createRequire(path.join(docsDir, "package.json"));

const icon = fs.readFileSync(path.join(publicDir, "favicon.svg"), "utf-8");

const font = fs.readFileSync(
  requireFromDocs.resolve("@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-600-normal.woff2"),
  "base64"
);

const html = `<!doctype html>
<style>
  @font-face {
    font-family: "IBM Plex Sans";
    font-weight: 600;
    src: url(data:font/woff2;base64,${font});
  }
  body {
    display: flex;
    flex-direction: column;
    gap: 48px;
    align-items: center;
    justify-content: center;
    height: 630px;
    margin: 0;
    background: #fff;
  }
  svg {
    width: 270px;
  }
  p {
    margin: 0;
    font: 600 58px/1.3 "IBM Plex Sans";
    color: #18181b;
  }
  span {
    text-decoration: underline 5px #0369a5;
    text-underline-offset: 16px;
  }
</style>
${icon}
<p>Data fetching for <span>Async React</span></p>`;

const browser = await chromium.launch();

const page = await browser.newPage({
  colorScheme: "light",
  viewport: { width: 1200, height: 630 },
});

await page.setContent(html);

await page.evaluate(async () => {
  await document.fonts.ready;
});

await page.screenshot({ path: path.join(publicDir, "og.png") });

await browser.close();
