import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { parse } from "yaml";

import { PUBLIC_BASE_URL, buildOutputs } from "./build-ai-docs.mjs";
import {
  buildExample,
  buildLlmsFullTxt,
  buildLlmsTxt,
  collectFields,
  describeType,
  flattenSchema,
  openApiToMarkdown,
  resolveRef
} from "./openapi-to-markdown.mjs";

const document = {
  openapi: "3.0.0",
  info: {
    title: "Test API",
    version: "9.9.9",
    description: "First paragraph.\nSecond paragraph."
  },
  servers: [
    { url: "https://api.example.com", description: "Production" },
    { url: "https://stage.example.com", description: "Staging" }
  ],
  paths: {
    "/orders": {
      post: {
        summary: "Submit an order",
        operationId: "submitOrder",
        parameters: [
          {
            in: "header",
            name: "Api-Key",
            required: true,
            schema: { type: "string" },
            description: "The key | with a pipe."
          }
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OrderRequest" },
              examples: {
                minimal: { summary: "Smallest order", value: { name: "A" } }
              }
            }
          }
        },
        responses: {
          200: {
            description: "Created.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OrderDetail" }
              }
            }
          },
          400: {
            description: "Refused.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" }
              }
            }
          }
        }
      },
      get: {
        summary: "Search orders",
        responses: {
          200: {
            description: "Matches.",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/Order" }
                }
              }
            }
          }
        }
      }
    }
  },
  components: {
    schemas: {
      OrderRequest: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", maxLength: 40, description: "Name." },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: { content: { type: "string" } }
            }
          }
        }
      },
      Order: {
        type: "object",
        properties: {
          orderId: { type: "integer", example: 7 },
          status: { type: "string", enum: ["Live", "Complete"] }
        }
      },
      OrderDetail: {
        allOf: [
          { $ref: "#/components/schemas/Order" },
          {
            type: "object",
            required: ["projectId"],
            properties: { projectId: { type: "integer", example: 3 } }
          }
        ]
      },
      ErrorResponse: {
        type: "object",
        properties: {
          code: {
            type: "integer",
            format: "int32",
            enum: [2000, 3000],
            example: 3000
          },
          message: { type: "string", example: "Invalid" }
        }
      }
    }
  }
};

describe("resolveRef", () => {
  it("follows a local reference", () => {
    assert.equal(
      resolveRef(document, "#/components/schemas/Order").type,
      "object"
    );
  });

  it("refuses a remote or missing reference", () => {
    assert.throws(() => resolveRef(document, "other.yaml#/X"), /local/);
    assert.throws(
      () => resolveRef(document, "#/components/schemas/Nope"),
      /not found/
    );
  });
});

describe("flattenSchema", () => {
  it("merges allOf parts and their required lists", () => {
    const flat = flattenSchema(document, {
      $ref: "#/components/schemas/OrderDetail"
    });

    assert.deepEqual(Object.keys(flat.properties), [
      "orderId",
      "status",
      "projectId"
    ]);
    assert.deepEqual(flat.required, ["projectId"]);
  });

  it("stops at a reference that refers back to itself", () => {
    const looping = {
      components: {
        schemas: {
          Node: {
            type: "object",
            properties: { next: { $ref: "#/components/schemas/Node" } }
          }
        }
      }
    };

    assert.doesNotThrow(() =>
      collectFields(looping, { $ref: "#/components/schemas/Node" })
    );
  });
});

describe("describeType", () => {
  it("names formats, enums, limits, arrays and references", () => {
    assert.equal(
      describeType(document, {
        type: "integer",
        format: "int32",
        enum: [2000, 3000]
      }),
      "integer (int32), one of: 2000, 3000"
    );
    assert.equal(
      describeType(document, { type: "string", maxLength: 40 }),
      "string, max length 40"
    );
    assert.equal(
      describeType(document, {
        type: "array",
        items: { $ref: "#/components/schemas/Order" }
      }),
      "array of Order"
    );
  });
});

describe("collectFields", () => {
  it("expands arrays of objects with dotted names and marks required", () => {
    const rows = collectFields(document, {
      $ref: "#/components/schemas/OrderRequest"
    });

    assert.deepEqual(
      rows.map(({ name, required }) => [name, required]),
      [
        ["name", true],
        ["items", false],
        ["items[].content", false]
      ]
    );
  });
});

describe("buildExample", () => {
  it("builds an example from field examples, first enum value otherwise", () => {
    assert.deepEqual(
      buildExample(document, { $ref: "#/components/schemas/Order" }),
      { orderId: 7, status: "Live" }
    );
  });
});

describe("openApiToMarkdown", () => {
  const markdown = openApiToMarkdown(document, {
    sourceUrl: "https://example.com/spec.yaml"
  });

  it("starts with the title and version and names its source", () => {
    assert.match(markdown, /^# Test API 9\.9\.9\n/);
    assert.match(markdown, /https:\/\/example\.com\/spec\.yaml/);
  });

  it("keeps the description's paragraphs apart", () => {
    assert.match(markdown, /First paragraph\.\n\nSecond paragraph\./);
  });

  it("lists the servers", () => {
    assert.match(markdown, /- `https:\/\/stage\.example\.com`: Staging/);
  });

  it("keeps the spec's operation order", () => {
    assert.ok(
      markdown.indexOf("### POST /orders") <
        markdown.indexOf("### GET /orders")
    );
  });

  it("escapes a pipe inside a table cell", () => {
    assert.match(markdown, /The key \\\| with a pipe\./);
  });

  it("shows named request examples as JSON", () => {
    assert.match(
      markdown,
      /Example `minimal`: Smallest order\n\n```json\n\{\n {2}"name": "A"\n\}\n```/
    );
  });

  it("shows the error code as a number", () => {
    assert.match(
      markdown,
      /\| `code` \| integer \(int32\), one of: 2000, 3000 \| no \|/
    );
    assert.match(markdown, /"code": 3000/);
  });

  it("leaves out an example that would miss fields", () => {
    const partial = openApiToMarkdown({
      info: { title: "T", version: "1" },
      paths: {
        "/x": {
          get: {
            responses: {
              200: {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        known: { type: "string", example: "a" },
                        unknown: { type: "string" }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    });

    assert.doesNotMatch(partial, /Example/);
  });

  it("lists every schema", () => {
    ["OrderRequest", "Order", "OrderDetail", "ErrorResponse"].forEach(
      (name) => assert.match(markdown, new RegExp(`^### ${name}$`, "m"))
    );
  });
});

describe("llms.txt", () => {
  const versions = [
    {
      version: "2.0.0",
      markdownUrl: "https://x/2.0.0.md",
      specUrl: "https://x/2.0.0.yaml"
    },
    {
      version: "1.0.0",
      markdownUrl: "https://x/1.0.0.md",
      specUrl: "https://x/1.0.0.yaml"
    }
  ];
  const text = buildLlmsTxt({
    title: "Test API",
    summary: "One line.",
    details: "More.",
    versions
  });

  it("follows the llms.txt layout: H1, summary quote, link sections", () => {
    assert.match(text, /^# Test API\n\n> One line\.\n\nMore\.\n\n## Current version\n/);
  });

  it("puts the newest version first and older ones under Optional", () => {
    const optional = text.indexOf("## Optional");

    assert.ok(text.indexOf("https://x/2.0.0.md") < optional);
    assert.ok(text.indexOf("https://x/1.0.0.md") > optional);
  });

  it("builds llms-full.txt from the latest reference", () => {
    assert.equal(
      buildLlmsFullTxt({
        title: "Test API",
        summary: "One line.",
        latestMarkdown: "# Ref\n"
      }),
      "# Test API\n\n> One line.\n\n# Ref\n"
    );
  });
});

describe("generated files in this repo", () => {
  it("cover every listed version and match the committed files", async () => {
    const outputs = await buildOutputs();
    const versions = JSON.parse(
      await readFile(
        new URL("../customer-api/versions.json", import.meta.url),
        "utf8"
      )
    );

    assert.equal(outputs.length, versions.length + 2);

    await Promise.all(
      outputs.map(async ({ file, content }) =>
        assert.equal(
          await readFile(file, "utf8"),
          content,
          `${file} is out of date: run npm run build:ai-docs`
        )
      )
    );
  });

  it("link only to files served from main", async () => {
    const llms = await readFile(
      new URL("../llms.txt", import.meta.url),
      "utf8"
    );
    const links = [...llms.matchAll(/\]\((https:[^)]+)\)/g)].map(
      ([, url]) => url
    );

    assert.ok(links.length > 0);
    links.forEach((url) => assert.ok(url.startsWith(PUBLIC_BASE_URL)));
  });

  it("parse every listed spec", async () => {
    const versions = JSON.parse(
      await readFile(
        new URL("../customer-api/versions.json", import.meta.url),
        "utf8"
      )
    );

    await Promise.all(
      versions.map(async ({ version }) => {
        const spec = parse(
          await readFile(
            new URL(`../customer-api/${version}.yaml`, import.meta.url),
            "utf8"
          )
        );

        assert.equal(spec.info.version, version);
      })
    );
  });
});
