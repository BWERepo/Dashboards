// Builds websites-dashboard/index.html: last update, last live deploy and open pull requests for every website.
// Read-only. Uses the signed-in `gh` (GitHub) and `wrangler` (Cloudflare) CLIs. Usage: node websites-dashboard/build.mjs
import { exec, execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
if (!existsSync(join(here, "sites.mjs"))) { console.error("No site list yet: copy sites.example.mjs to sites.mjs and fill it in."); process.exit(1); }
const { GROUPS, NOT_SITES, OWNERS } = await import("./sites.mjs");
const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => execFile(cmd, args, { encoding: "utf8", maxBuffer: 32 << 20, windowsHide: true, ...opts },
  (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim())) : resolve(out.trim()))));
const sites = GROUPS.flatMap((g) => g.sites);

// ---- GitHub: one query per account
const tokens = {};
async function github(owner, path, body) {
  const r = await fetch(`https://api.github.com/${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { Authorization: `Bearer ${tokens[owner]}`, Accept: "application/vnd.github+json", "User-Agent": "websites-dashboard" }, signal: AbortSignal.timeout(45000) });
  if (!r.ok) throw new Error(`GitHub ${r.status} for ${path}`);
  return r.json();
}
const REPO = `nameWithOwner url isArchived
  defaultBranchRef { target { ... on Commit { oid committedDate messageHeadline messageBody } } }
  pullRequests(states: OPEN, first: 50, orderBy: {field: CREATED_AT, direction: DESC}) { nodes {
    number title url isDraft createdAt mergeable mergeStateStatus reviewDecision
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
  deployments(first: 50, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { environment createdAt commitOid latestStatus { state } } }`;
async function accountRepos(owner) {
  tokens[owner] = await run("gh", ["auth", "token", "-u", owner]);
  const listed = await github(owner, "graphql", { query: `{ user(login: "${owner}") { repositories(first: 100, ownerAffiliations: OWNER) { nodes { nameWithOwner isArchived } } } }` });
  const all = listed.data.user.repositories.nodes.filter((r) => !r.isArchived).map((r) => r.nameWithOwner);
  const wanted = sites.map((s) => s.repo).filter((r) => r?.startsWith(owner + "/"));
  const query = () => github(owner, "graphql", { query: `{ ${wanted.map((r, i) => `r${i}: repository(owner: "${owner}", name: "${r.split("/")[1]}") { ${REPO} }`).join("\n")} }` });
  let res = await query();
  // GitHub works out "can this merge?" on first request, so ask again when any answer is still unknown.
  for (let i = 0; i < 3 && Object.values(res.data).some((r) => r?.pullRequests.nodes.some((p) => p.mergeable === "UNKNOWN")); i++) {
    await new Promise((r) => setTimeout(r, 3000));
    res = await query();
  }
  return { all, repos: Object.values(res.data).filter(Boolean) };
}

function readiness(p) {
  const checks = p.commits.nodes[0]?.commit.statusCheckRollup?.state;
  const why = [];
  if (p.isDraft) why.push("still a draft");
  if (p.mergeable === "CONFLICTING") why.push("merge conflict");
  if (checks === "FAILURE" || checks === "ERROR") why.push("checks failing");
  if (checks === "PENDING" || checks === "EXPECTED") why.push("checks running");
  if (p.reviewDecision === "CHANGES_REQUESTED") why.push("changes requested");
  if (p.reviewDecision === "REVIEW_REQUIRED") why.push("needs a review");
  if (p.mergeable === "UNKNOWN") why.push("GitHub has not worked out whether it conflicts");
  if (!why.length && p.mergeStateStatus === "BLOCKED") why.push("blocked by branch rules");
  if (!why.length && p.mergeStateStatus === "BEHIND") why.push("branch is out of date");
  return { ready: !why.length, why: why.length ? why.join(", ") : checks ? "checks passed, no conflict" : "no conflict (no checks ran)" };
}

// ---- Cloudflare. Wrangler is slow to start, so at most 6 run at once.
let free = 6; const queue = [];
async function wrangler(args) {
  if (free > 0) free--; else await new Promise((r) => queue.push(r));
  try {
    const out = await new Promise((resolve, reject) => exec(`npx --no-install wrangler ${args} --json`, { cwd: homedir(), encoding: "utf8", timeout: 60000, maxBuffer: 16 << 20, windowsHide: true,
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" } }, (err, o, e) => (err ? reject(new Error(`${o}${e}` || err.message)) : resolve(o))));
    return JSON.parse(out.slice(out.search(/^\[/m)));
  } finally { const next = queue.shift(); if (next) next(); else free++; }
}

// Each returns { at, via, sha?, approx?, failedAt? }; at = null means it has never been deployed.
async function deployOf(s, repo) {
  if (s.built) return { at: JSON.parse(readFileSync(s.built, "utf8")).lastBuilt, via: "FTP upload", approx: "Time of the last build, which is uploaded straight after. The server does not report an upload time." };
  if (s.header) {
    const r = await fetch(s.header, { method: "HEAD", signal: AbortSignal.timeout(20000) });
    const lm = r.ok && r.headers.get("last-modified");
    if (!lm) throw new Error("the live page gave no upload time");
    return { at: new Date(lm).toISOString(), via: "FTP upload" };
  }
  const env = s.env || "production";
  const gh = (repo?.deployments.nodes || []).filter((d) => d.environment === env);
  const good = gh.find((d) => ["SUCCESS", "INACTIVE"].includes(d.latestStatus?.state));
  const failedAt = gh.find((d) => ["FAILURE", "ERROR"].includes(d.latestStatus?.state) && (!good || d.createdAt > good.createdAt))?.createdAt;
  if (good) return { at: good.createdAt, sha: good.commitOid, via: "GitHub Actions", failedAt };
  if (s.pages) {
    const list = (await wrangler(`pages deployment list --project-name ${s.pages}`)).filter((d) => d.Environment === "Production");
    const ok = list.findIndex((d) => !/fail|cancel|skip/i.test(d.Status));
    const dateOf = async (d) => (await github(s.repo.split("/")[0], `repos/${s.repo}/commits/${d.Source}`)).commit.committer.date;
    return { at: ok < 0 ? null : await dateOf(list[ok]), sha: list[ok]?.Source, via: "Cloudflare Pages", failedAt: ok !== 0 && list[0] ? await dateOf(list[0]) : undefined,
      failures: ok < 0 ? list.length : ok, approx: "Time of the commit Cloudflare Pages built. It builds on every push." };
  }
  if (s.worker) {
    try {
      const list = (await wrangler(`deployments list --name ${s.worker}`)).filter((d) => d.annotations?.["workers/triggered_by"] !== "secret");
      return { at: list.map((d) => d.created_on).sort().pop() || null, via: "Cloudflare", failedAt };
    } catch (e) {
      if (/does not exist|10007/.test(e.message)) return { at: null, failedAt };
      throw new Error("Cloudflare could not be read (is wrangler signed in?)");
    }
  }
  return { at: null, failedAt };
}

const SKIP = new Set(["node_modules", ".git", "dist", "dist2", ".wrangler", ".cache", "Log", ".output", ".astro"]);
function newestFile(dir) {
  let max = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    max = Math.max(max, e.isDirectory() ? newestFile(p) : statSync(p).mtimeMs);
  }
  return max;
}
const git = (dir, ...args) => run("git", ["-C", dir, ...args]);
async function updateOf(s, repo) {
  if (repo) { const c = repo.defaultBranchRef.target; const pr = c.messageHeadline.match(/^Merge pull request (#\d+)/), title = c.messageBody.split("\n").find(Boolean);
    return { at: c.committedDate, what: pr && title ? `${pr[1]} ${title}` : c.messageHeadline, from: "GitHub" }; }
  if (s.repo) throw new Error("GitHub repo not found");
  const top = await git(s.local, "rev-parse", "--show-prefix").catch(() => null);
  if (top !== "") return { at: new Date(newestFile(s.local)).toISOString(), what: "Newest file in the folder", from: "This PC, no Git" };
  const [at, ...what] = (await git(s.local, "log", "-1", "--format=%cI%n%s")).split("\n");
  const dirty = (await git(s.local, "status", "--porcelain")).split("\n").filter(Boolean).length;
  return { at: new Date(at).toISOString(), what: what.join(" "), from: "This PC only", dirty, git: true };
}

// Changes made after the live deploy, leaving out release stamps and project-status notes.
// Sites deployed from this PC are committed a few minutes after going live, so commits within GRACE of the deploy are that same work.
const GRACE = 15 * 6e4;
const NOISE = /^(release|staging|production) v|project[_ ]status|^status:|^merge branch/i;
async function waitingOf(s, repo, upd, dep) {
  if (!dep.at) return null;
  let list, more = false;
  const since = new Date(Date.parse(dep.at) + GRACE).toISOString();
  if (repo) {
    const owner = s.repo.split("/")[0], head = repo.defaultBranchRef.target.oid;
    if (dep.sha) {
      const c = await github(owner, `repos/${s.repo}/compare/${dep.sha}...${head}`);
      list = c.commits.map((x) => x.commit.message); more = c.ahead_by > c.commits.length;
    } else { list = (await github(owner, `repos/${s.repo}/commits?per_page=100&since=${since}`)).map((x) => x.commit.message).reverse(); more = list.length === 100; }
  } else if (upd.git) list = (await git(s.local, "log", "--reverse", "--format=%s", `--since=${since}`)).split("\n").filter(Boolean);
  else return null;
  // Merged PRs are the units people recognise; when there are none, count the plain commits.
  const heads = list.map((m) => m.split("\n").filter(Boolean)).filter((l) => l.length && !NOISE.test(l[0]));
  const merged = heads.filter((l) => /^Merge pull request #\d+/.test(l[0]) || /\(#\d+\)$/.test(l[0]));
  const items = merged.length ? merged.map((l) => (l[0].startsWith("Merge") ? `#${l[0].match(/#(\d+)/)[1]} ${l[1] || ""}` : l[0])) : heads.map((l) => l[0]);
  return { count: items.length, more, unit: merged.length ? "merged PR" : "commit", items: items.reverse().slice(0, 40) };
}

const notes = [];
const accounts = await Promise.all(OWNERS.map((o) => accountRepos(o).catch((e) => { notes.push(`GitHub account ${o} could not be read: ${e.message}`); return { all: [], repos: [] }; })));
const repos = new Map(accounts.flatMap((a) => a.repos).map((r) => [r.nameWithOwner, r]));
const known = new Set([...sites.map((s) => s.repo), ...NOT_SITES]);
const unlisted = accounts.flatMap((a) => a.all).filter((r) => !known.has(r));
if (unlisted.length) notes.push(`Repos not on this page yet (add them to sites.mjs): ${unlisted.join(", ")}`);

const attempt = (p) => p.catch((e) => ({ error: e.message.split("\n")[0].slice(0, 200) }));
async function collect(s) {
  const repo = repos.get(s.repo);
  const [updated, deployed] = await Promise.all([attempt(updateOf(s, repo)), attempt(deployOf(s, repo))]);
  const waiting = await attempt(waitingOf(s, repo, updated, deployed));
  const prs = repo && repo.pullRequests.nodes.map((p) => ({ number: p.number, title: p.title, url: p.url, createdAt: p.createdAt, ...readiness(p) }));
  return { name: s.name, url: s.url, note: s.note, repo: s.repo, repoUrl: repo?.url, updated, deployed, waiting, prs: prs || null };
}
const groups = await Promise.all(GROUPS.map(async (g) => ({ name: g.name, sites: await Promise.all(g.sites.map(collect)) })));
const data = { generatedAt: new Date().toISOString(), groups, notes };

writeFileSync(join(here, "index.html"), readFileSync(join(here, "page-template.html"), "utf8").replace("/*__DATA__*/null", () => JSON.stringify(data).replace(/</g, "\\u003c")));
for (const s of groups.flatMap((g) => g.sites)) console.log([s.name, s.updated.at || s.updated.error, s.deployed.at || s.deployed.error || "never", s.waiting?.error || (s.waiting ? `${s.waiting.count} waiting` : "-"), `${s.prs?.length ?? "-"} PRs`].join(" | "));
for (const n of notes) console.log("NOTE", n);
