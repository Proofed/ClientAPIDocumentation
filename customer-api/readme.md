# Client API documentation

The YAML files here (`1.0.0.yaml` to the newest, listed in `versions.json`) are the single source of the Client API documentation. The Customer Portal shows them, and these files are generated from them for AI assistants:

- `<version>.md`: the whole reference of that version as Markdown.
- `/llms.txt` and `/llms-full.txt` (repository root): the [llms.txt](https://llmstxt.org) index and the newest reference in one file.

After changing a spec or `versions.json`, run `npm ci` once, then `npm run build:ai-docs`, and commit the regenerated files. The `AI docs` check fails a pull request that skips this.

`main` is what partners see: merge a change only once the API change it describes is in production.
