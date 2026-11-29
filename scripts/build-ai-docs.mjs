// PP-2662: writes the Markdown export of every version listed in
// customer-api/versions.json, plus llms.txt and llms-full.txt, from
// the OpenAPI specs. `--check` writes nothing and fails when a
// generated file is missing or out of date, so CI catches a spec
// change that was not regenerated.
//
//   npm run build:ai-docs   regenerate
//   npm run check:ai-docs   verify (CI)

import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import {
  buildLlmsFullTxt,
  buildLlmsTxt,
  openApiToMarkdown
} from "./openapi-to-markdown.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const API_DIR = join(ROOT, "customer-api");
// Where main is served from: what partners and the Customer Portal read.
export const PUBLIC_BASE_URL =
  "https://raw.githubusercontent.com/Proofed/ClientAPIDocumentation/refs/heads/main";

const TITLE = "Proofed Client API";
const SUMMARY =
  "REST API for Proofed customers: submit editing and proofreading orders, look them up, and receive order status webhooks.";
const DETAILS = [
  "Each reference below is generated from the OpenAPI specification beside it, which is the single source. Use the staging server (`https://stageapi.proofed.com`) while building and testing; production is `https://api.proofed.com`.",
  "",
  "Every request is authenticated with the `Api-Key` and `Organization-Key` headers. Errors return `code` as a number (2000 general, 3000 invalid value, 4000 duplicate, 5000 required value missing, 6000 not allowed, 7000 missing or invalid header) with `field` and `message`."
].join("\n");

/** Every file this script owns, with its expected content. */
export const buildOutputs = async () => {
  const versionList = JSON.parse(
    await readFile(join(API_DIR, "versions.json"), "utf8")
  );
  const versions = await Promise.all(
    versionList.map(async ({ version }) => {
      const specFile = join(API_DIR, `${version}.yaml`);
      const specUrl = `${PUBLIC_BASE_URL}/customer-api/${basename(specFile)}`;
      const markdownFile = join(API_DIR, `${version}.md`);
      const document = parse(await readFile(specFile, "utf8"));

      if (document?.info?.version !== version) {
        throw new Error(
          `${relative(ROOT, specFile)} says version ${document?.info?.version}, versions.json says ${version}`
        );
      }

      return {
        version,
        specUrl,
        markdownFile,
        markdownUrl: `${PUBLIC_BASE_URL}/customer-api/${version}.md`,
        markdown: openApiToMarkdown(document, { sourceUrl: specUrl })
      };
    })
  );

  return [
    ...versions.map(({ markdownFile, markdown }) => ({
      file: markdownFile,
      content: markdown
    })),
    {
      file: join(ROOT, "llms.txt"),
      content: buildLlmsTxt({
        title: TITLE,
        summary: SUMMARY,
        details: DETAILS,
        versions
      })
    },
    {
      file: join(ROOT, "llms-full.txt"),
      content: buildLlmsFullTxt({
        title: TITLE,
        summary: SUMMARY,
        latestMarkdown: versions[0].markdown
      })
    }
  ];
};

const readOrEmpty = (file) => readFile(file, "utf8").catch(() => "");

const main = async () => {
  const isCheck = process.argv.includes("--check");
  const outputs = await buildOutputs();
  const stale = [];

  await Promise.all(
    outputs.map(async ({ file, content }) => {
      if ((await readOrEmpty(file)) === content) {
        return;
      }

      if (isCheck) {
        stale.push(relative(ROOT, file));
      } else {
        await writeFile(file, content);
      }
    })
  );

  if (stale.length > 0) {
    console.error(
      `Out of date (run npm run build:ai-docs): ${stale.sort().join(", ")}`
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    isCheck
      ? `${outputs.length} generated files are up to date`
      : `${outputs.length} generated files written`
  );
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
