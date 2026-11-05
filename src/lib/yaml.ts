import { loadAll } from "js-yaml";
export { dump } from "js-yaml";
/** Keep empty/comment-only configuration valid while using the hardened YAML parser. */
export function load(text: string): unknown {
  const documents = loadAll(text);
  if (documents.length > 1) throw new Error("Expected a single YAML document");
  return documents[0];
}
