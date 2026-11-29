// PP-2662: turns an OpenAPI 3 document into plain Markdown, and builds
// llms.txt / llms-full.txt (https://llmstxt.org) for AI assistants.
// The YAML specs in customer-api/ stay the single source; everything
// here is generated from them by scripts/build-ai-docs.mjs.

const HTTP_METHODS = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options"
];

// How deep nested objects are expanded into dotted field names.
const MAX_FIELD_DEPTH = 6;

const SCHEMA_REF_PREFIX = "#/components/schemas/";

/** Collapses whitespace so a value fits in one table cell. */
const toCell = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();

/**
 * Folded YAML text as Markdown paragraphs. A folded scalar keeps a
 * line break only where the source had a blank line, so each break
 * becomes a paragraph break (a single one would be joined up again).
 */
const toBlock = (value) =>
  String(value ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n\n");

const refName = (ref) =>
  ref.startsWith(SCHEMA_REF_PREFIX)
    ? ref.slice(SCHEMA_REF_PREFIX.length)
    : ref;

/** Follows a local `#/...` reference. Throws on one it cannot find. */
export const resolveRef = (document, ref) => {
  if (!ref.startsWith("#/")) {
    throw new Error(`Only local references are supported: ${ref}`);
  }

  const target = ref
    .slice(2)
    .split("/")
    .reduce(
      (node, key) =>
        node?.[key.replace(/~1/g, "/").replace(/~0/g, "~")],
      document
    );

  if (target === undefined) {
    throw new Error(`Reference not found: ${ref}`);
  }

  return target;
};

/**
 * The schema with `$ref` followed and `allOf` merged into one object
 * (properties and required lists combined, in order).
 */
export const flattenSchema = (document, schema, seen = []) => {
  if (!schema) {
    return {};
  }

  if (schema.$ref) {
    if (seen.includes(schema.$ref)) {
      return { type: "object", description: `See ${refName(schema.$ref)}.` };
    }

    return flattenSchema(document, resolveRef(document, schema.$ref), [
      ...seen,
      schema.$ref
    ]);
  }

  if (!schema.allOf) {
    return schema;
  }

  const { allOf, ...rest } = schema;

  return allOf.reduce(
    (merged, part) => {
      const flat = flattenSchema(document, part, seen);

      return {
        ...flat,
        ...merged,
        type: merged.type ?? flat.type,
        description: merged.description ?? flat.description,
        properties: { ...merged.properties, ...flat.properties },
        required: [...(merged.required ?? []), ...(flat.required ?? [])]
      };
    },
    { ...rest, properties: { ...rest.properties } }
  );
};

/** A short type label: `string (uuid)`, `array of Order`, `integer, one of: 1, 2`. */
export const describeType = (document, schema) => {
  if (!schema) {
    return "";
  }

  if (schema.$ref) {
    const target = resolveRef(document, schema.$ref);

    if (target.type && target.type !== "object" && !target.properties) {
      return describeType(document, target);
    }

    return refName(schema.$ref);
  }

  if (schema.type === "array") {
    return `array of ${describeType(document, schema.items) || "any"}`;
  }

  const base = schema.allOf ? "object" : schema.type ?? "any";
  const parts = [schema.format ? `${base} (${schema.format})` : base];

  if (schema.enum) {
    parts.push(`one of: ${schema.enum.join(", ")}`);
  }

  if (schema.maxLength !== undefined) {
    parts.push(`max length ${schema.maxLength}`);
  }

  if (schema.minLength !== undefined) {
    parts.push(`min length ${schema.minLength}`);
  }

  if (schema.maximum !== undefined) {
    parts.push(`maximum ${schema.maximum}`);
  }

  if (schema.minimum !== undefined) {
    parts.push(`minimum ${schema.minimum}`);
  }

  return parts.join(", ");
};

/**
 * One row per field, nested objects and arrays of objects expanded
 * with dotted names (`workItem[].content`).
 */
export const collectFields = (
  document,
  schema,
  prefix = "",
  depth = 0
) => {
  const flat = flattenSchema(document, schema);

  if (flat.type === "array" && prefix === "") {
    return collectFields(document, flat.items, "[]", depth);
  }

  const required = new Set(flat.required ?? []);

  return Object.entries(flat.properties ?? {}).flatMap(
    ([name, property]) => {
      const fieldName = prefix ? `${prefix}.${name}` : name;
      const flatProperty = flattenSchema(document, property);
      const row = {
        name: fieldName,
        type: describeType(document, property),
        required: required.has(name),
        description: toCell(
          property.description ?? flatProperty.description
        )
      };

      if (depth >= MAX_FIELD_DEPTH) {
        return [row];
      }

      if (flatProperty.properties || flatProperty.allOf) {
        return [
          row,
          ...collectFields(document, property, fieldName, depth + 1)
        ];
      }

      if (flatProperty.type === "array" && flatProperty.items) {
        const items = flattenSchema(document, flatProperty.items);

        if (items.properties) {
          return [
            row,
            ...collectFields(
              document,
              flatProperty.items,
              `${fieldName}[]`,
              depth + 1
            )
          ];
        }
      }

      return [row];
    }
  );
};

/** An example value built from the schema's own `example` fields. */
export const buildExample = (document, schema, depth = 0) => {
  const flat = flattenSchema(document, schema);

  if (flat.example !== undefined) {
    return flat.example;
  }

  if (depth > MAX_FIELD_DEPTH) {
    return undefined;
  }

  if (flat.type === "array") {
    const item = buildExample(document, flat.items, depth + 1);

    return item === undefined ? [] : [item];
  }

  if (flat.properties) {
    return Object.fromEntries(
      Object.entries(flat.properties)
        .map(([name, property]) => [
          name,
          buildExample(document, property, depth + 1)
        ])
        .filter(([, value]) => value !== undefined)
    );
  }

  if (flat.enum) {
    return flat.enum[0];
  }

  return undefined;
};

/**
 * Whether a built example has a value for every top-level field. A
 * partial one would read as the whole payload, so it is left out.
 */
const isCompleteExample = (document, schema, example) => {
  const flat = flattenSchema(document, schema);
  const target = flat.type === "array" ? example?.[0] : example;
  const fields = Object.keys(
    flattenSchema(document, flat.type === "array" ? flat.items : flat)
      .properties ?? {}
  );

  return (
    fields.length > 0 &&
    target !== null &&
    typeof target === "object" &&
    fields.every((field) => target[field] !== undefined)
  );
};

const fieldTable = (rows) => {
  if (rows.length === 0) {
    return "";
  }

  return [
    "| Field | Type | Required | Description |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      ({ name, type, required, description }) =>
        `| \`${name}\` | ${toCell(type)} | ${required ? "yes" : "no"} | ${description} |`
    )
  ].join("\n");
};

const jsonBlock = (value) =>
  ["```json", JSON.stringify(value, null, 2), "```"].join("\n");

const schemaLabel = (document, schema) =>
  schema.$ref ? refName(schema.$ref) : describeType(document, schema);

const renderParameters = (document, parameters) => {
  const resolved = parameters.map((parameter) =>
    parameter.$ref ? resolveRef(document, parameter.$ref) : parameter
  );

  return [
    "#### Parameters",
    "",
    "| Name | In | Required | Type | Description |",
    "| --- | --- | --- | --- | --- |",
    ...resolved.map(
      (parameter) =>
        `| \`${parameter.name}\` | ${parameter.in} | ${parameter.required ? "yes" : "no"} | ${toCell(describeType(document, parameter.schema))} | ${toCell(parameter.description)} |`
    )
  ].join("\n");
};

const renderExamples = (document, media) => {
  if (media.examples) {
    return Object.entries(media.examples).flatMap(([name, entry]) => {
      const example = entry.$ref
        ? resolveRef(document, entry.$ref)
        : entry;

      return [
        `Example \`${name}\`${example.summary ? `: ${toCell(example.summary)}` : ""}`,
        "",
        jsonBlock(example.value)
      ];
    });
  }

  if (media.example !== undefined) {
    return ["Example", "", jsonBlock(media.example)];
  }

  const built = buildExample(document, media.schema);

  if (!isCompleteExample(document, media.schema, built)) {
    return [];
  }

  return ["Example (from the field examples)", "", jsonBlock(built)];
};

const renderContent = (document, content) =>
  Object.entries(content ?? {}).flatMap(([mediaType, media]) => {
    const schema = media.schema ?? {};
    const rows = collectFields(document, schema);

    return [
      `Content type \`${mediaType}\`, schema \`${schemaLabel(document, schema)}\`.`,
      "",
      ...(rows.length > 0 ? [fieldTable(rows), ""] : []),
      ...renderExamples(document, media).flatMap((line) => [line, ""])
    ];
  });

const renderOperation = (document, path, method, operation) => {
  const lines = [
    `### ${method.toUpperCase()} ${path}`,
    "",
    ...(operation.summary ? [`**${toCell(operation.summary)}**`, ""] : []),
    ...(operation.operationId
      ? [`Operation id: \`${operation.operationId}\``, ""]
      : []),
    ...(operation.deprecated ? ["**Deprecated.**", ""] : []),
    ...(operation.description ? [toBlock(operation.description), ""] : [])
  ];

  if (operation.parameters?.length > 0) {
    lines.push(renderParameters(document, operation.parameters), "");
  }

  if (operation.requestBody) {
    const body = operation.requestBody.$ref
      ? resolveRef(document, operation.requestBody.$ref)
      : operation.requestBody;

    lines.push(
      "#### Request body",
      "",
      ...(body.required ? ["Required.", ""] : []),
      ...(body.description ? [toBlock(body.description), ""] : []),
      ...renderContent(document, body.content)
    );
  }

  lines.push("#### Responses", "");

  Object.entries(operation.responses ?? {}).forEach(
    ([status, response]) => {
      const resolved = response.$ref
        ? resolveRef(document, response.$ref)
        : response;

      lines.push(
        `##### ${status}`,
        "",
        ...(resolved.description ? [toBlock(resolved.description), ""] : []),
        ...renderContent(document, resolved.content)
      );
    }
  );

  return lines.join("\n");
};

/** The whole document as one Markdown page. */
export const openApiToMarkdown = (document, { sourceUrl } = {}) => {
  const { info = {}, servers = [], paths = {}, components = {} } =
    document;
  const lines = [
    `# ${info.title ?? "API"} ${info.version ?? ""}`.trim(),
    ""
  ];

  if (sourceUrl) {
    lines.push(
      `Generated from the OpenAPI specification: ${sourceUrl}. That file is the source; this page is regenerated from it.`,
      ""
    );
  }

  if (info.description) {
    lines.push(toBlock(info.description), "");
  }

  if (servers.length > 0) {
    lines.push(
      "## Servers",
      "",
      ...servers.map(
        (server) =>
          `- \`${server.url}\`${server.description ? `: ${toCell(server.description)}` : ""}`
      ),
      ""
    );
  }

  lines.push("## Endpoints", "");

  Object.entries(paths).forEach(([path, pathItem]) => {
    Object.keys(pathItem)
      .filter((method) => HTTP_METHODS.includes(method))
      .forEach(
      (method) => {
        lines.push(
          renderOperation(document, path, method, {
            ...pathItem[method],
            parameters: [
              ...(pathItem.parameters ?? []),
              ...(pathItem[method].parameters ?? [])
            ]
          }),
          ""
        );
      }
    );
  });

  const schemas = Object.entries(components.schemas ?? {});

  if (schemas.length > 0) {
    lines.push("## Schemas", "");

    schemas.forEach(([name, schema]) => {
      const flat = flattenSchema(document, schema);
      const rows = collectFields(document, schema);

      lines.push(
        `### ${name}`,
        "",
        ...(flat.description ? [toBlock(flat.description), ""] : []),
        ...(rows.length > 0
          ? [fieldTable(rows), ""]
          : [`Type: ${toCell(describeType(document, schema))}.`, ""])
      );
    });
  }

  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
};

/**
 * llms.txt: a title, a one-line summary, then a list of links to the
 * Markdown and the specification of each version, newest first.
 */
export const buildLlmsTxt = ({ title, summary, details, versions }) => {
  const [latest, ...older] = versions;
  const entry = ({ version, markdownUrl, specUrl }) => [
    `- [Version ${version} reference (Markdown)](${markdownUrl}): every endpoint, field, error and webhook of version ${version}.`,
    `- [Version ${version} OpenAPI specification (YAML)](${specUrl}): the machine-readable source of the reference.`
  ];

  return `${[
    `# ${title}`,
    "",
    `> ${summary}`,
    "",
    details,
    "",
    "## Current version",
    "",
    ...entry(latest),
    "",
    ...(older.length > 0
      ? ["## Optional", "", ...older.flatMap(entry), ""]
      : [])
  ]
    .join("\n")
    .trim()}\n`;
};

/** llms-full.txt: the llms.txt header and the latest reference in full. */
export const buildLlmsFullTxt = ({ title, summary, latestMarkdown }) =>
  `${[`# ${title}`, "", `> ${summary}`, "", latestMarkdown.trim()].join(
    "\n"
  )}\n`;
