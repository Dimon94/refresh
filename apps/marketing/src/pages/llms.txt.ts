import type { APIRoute } from "astro";
import { GITHUB_REPOSITORY_URL } from "../lib/site";

export const GET: APIRoute = () =>
  new Response(
    `# Refresh

> An open-source control plane for coding agents. Refresh is an unofficial fork of T3 Code with an in-process plugin host.

- [Source](${GITHUB_REPOSITORY_URL})
- [Installation](${GITHUB_REPOSITORY_URL}/blob/main/docs/user/install.md)
- [User guide](${GITHUB_REPOSITORY_URL}/tree/main/docs/user)
- [Attribution](${GITHUB_REPOSITORY_URL}/blob/main/NOTICE)
`,
    { headers: { "Content-Type": "text/plain; charset=utf-8" } },
  );
