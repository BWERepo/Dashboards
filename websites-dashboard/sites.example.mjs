// Copy to sites.mjs (not committed: this repo is public) and list every website, one line each.
//   repo    GitHub "owner/name": last update, open PRs and (when Actions deploys it) deploys
//   env     GitHub deployment environment that means "live" (default "production")
//   worker  Cloudflare Worker name, for sites deployed with wrangler instead of GitHub Actions
//   pages   Cloudflare Pages project name, for sites Pages builds from GitHub
//   built   path to a version.json with "lastBuilt" (built, then uploaded by FTP straight after)
//   header  page whose Last-Modified header is the upload time
//   local   folder, for sites with no GitHub repo
//   note    shown under the site name
export const OWNERS = ["your-github-account"]; // each signed in with `gh auth login`

export const GROUPS = [
  { name: "Client sites", sites: [
    { name: "Example (GitHub Actions)", url: "https://example.com", repo: "your-github-account/example" },
    { name: "Example (wrangler)", url: "https://demo.example.com", repo: "your-github-account/demo", worker: "demo" },
    { name: "Example (folder only)", local: "C:/sites/example" },
  ] },
];

// Repos that are not websites. Any other repo missing from the list above is named at the foot of the page.
export const NOT_SITES = [];
