import { GITHUB_REPOSITORY_URL } from "./site";

export type JsonLd = Record<string, unknown>;

export const softwareJsonLd = (description: string): JsonLd => ({
  "@type": "SoftwareApplication",
  name: "Refresh",
  description,
  url: GITHUB_REPOSITORY_URL,
  downloadUrl: `${GITHUB_REPOSITORY_URL}/releases`,
  applicationCategory: "DeveloperApplication",
  license: "https://opensource.org/license/mit",
});

export const jsonLdGraph = (nodes: ReadonlyArray<JsonLd>): string =>
  JSON.stringify({ "@context": "https://schema.org", "@graph": nodes }).replace(/</g, "\\u003c");
