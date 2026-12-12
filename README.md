# PRMap

PRMap is a local web tool for GitHub pull-request triage. It answers two
questions that the GitHub web interface cannot answer:

1. **Which other open pull requests touch the same files as this PR, and do
   they edit the same lines?**
2. **Is this PR a backport of another PR, and which one should land first?**

The tool draws the result as a metro map: every target branch is a line,
every pull request is a stop on its branch line, and every touched file is a
station between the lines. File stations and PR stops are connected, and a
connector turns amber when the line ranges really overlap.

The default repository is `mixxxdj/mixxx`. It keeps three active branches
(`2.5` stable, `2.6` beta, `main` alpha), so one fix often exists as three
separate pull requests that reviewers cannot compare today. Any other public
repository works too: the branch list comes from the `base.ref` of the open
pull requests, so no configuration is needed.

This is version 1: local, single user, read-only.

---

## What it does

* **Start from a PR** — reads the PR, then every other open PR in the
  repository, and keeps the ones that touch at least one of its files.
* **Start from a file** — lists every open PR that touches a given path.
* **Line-level overlap** — added line ranges are parsed from the diff patch.
  Two PRs on the same file with disjoint hunks are joined by a plain grey
  connector; PRs editing the same region (or regions less than 3 context
  lines apart) get the amber "hot" connector and a conflict-risk percentage.
* **Branch lines** — each `base.ref` becomes a metro line with a stable
  colour. The known branches of the default repository keep the colours of
  the design mockup (`main` violet, `2.6` blue, `2.5` green).
* **Drafts** — draft PRs get a dashed amber ring and can be hidden with one
  click.
* **Backports** — dashed violet links between detected backport pairs, with
  the reasons shown in the PR table.
* **Hover** — hovering a stop or a station dims everything outside its
  neighbourhood.
* **Tables** — a PR table in suggested work order and a file table with the
  merged line ranges, the branches involved and a conflict-risk bar.
* **Caching** — API responses are cached in memory for 2 minutes, so opening
  the same analysis twice does not spend the rate limit again.

## Why it is needed

GitHub has no native way to find the pull requests that modify a file, and no
way to see collisions between open PRs before they collide at merge time.
Reviewing in the wrong order means reviewing a diff that will be rewritten by
the next merge. PRMap shows the order and the collisions before the work
starts.

---

## Run it

Requirements: Node.js 18 or newer. No other dependency, no build step.

```bash
npm install          # optional: there are no dependencies
npm start            # or: node server.js
```

Open <http://localhost:3000>.

1. Keep the repository field as `mixxxdj/mixxx`, or type another `owner/name`.
2. Choose **Start from a PR**, type a pull request number, press **Analyze**.
3. Or choose **Start from a file**, type a path such as
   `src/engine/bpm/bpmtap.cpp`, press **Analyze**.

`HOST` and `PORT` change the bind address (default `0.0.0.0:3000`). Use
`HOST=127.0.0.1` to keep the tool private to the machine.

### GitHub token

Without a token, GitHub allows **60 requests per hour** per IP address. One
analysis of a busy repository needs one request per open PR, so the anonymous
quota runs out quickly. The page then shows a banner with this instruction
instead of a blank screen, and keeps whatever it could read.

To use a token:

1. Create a personal access token. A classic token with the `public_repo`
   scope is enough (a fine-grained token with read access to public
   repositories also works). No write permission is needed.
2. Copy `.env.example` to `.env` and set the value:

   ```
   GITHUB_TOKEN=ghp_...
   ```

3. Restart `npm start`.

The token stays on your machine, is sent only to the GitHub API, and is never
written to the log or to the page. `.env` is in `.gitignore`.

### Other settings (`.env` or environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `GITHUB_TOKEN` | empty | GitHub personal access token |
| `DEFAULT_REPO` | `mixxxdj/mixxx` | repository shown when the page opens |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | bind address |
| `GITHUB_API_BASE` | `https://api.github.com` | API address, for GitHub Enterprise or a local mock |

---

## GitHub API endpoints used

All requests are read-only `GET` requests to REST API v3, made by the server.

| Endpoint | Why |
| --- | --- |
| `GET /repos/{owner}/{repo}/pulls?state=open` | list open PRs (number, title, author, `base.ref`, `draft`, body) |
| `GET /repos/{owner}/{repo}/pulls/{number}` | one PR, used when the starting PR is not in the open list |
| `GET /repos/{owner}/{repo}/pulls/{number}/files` | changed files with the unified diff `patch` |

Pagination is handled with the `Link` header. Pull requests are read 100 per
page, files 100 per page.

## How the map is computed

1. **Added lines.** `lib/overlap.js` walks each unified diff: a hunk header
   `@@ -a,b +c,d @@` sets the new-file line counter, `+` lines are recorded,
   `-` lines do not move the counter and context lines do. Neighbouring added
   lines are merged into one inclusive range `[start, end]`.
2. **Overlap.** Both PRs' ranges are widened by 3 context lines, then
   compared. Two hunks that are up to 6 lines apart therefore count as
   touching, which matches how git and reviewers see one region.
3. **Hotness.** A PR-to-file connector is amber when that PR's ranges
   intersect the ranges of at least one other visible PR on the same file.
   File-level sharing alone stays grey.
4. **Backports** (`lib/backports.js`) are best effort and need *different*
   target branches. Three signals are scored:
   * a `(#1234)` or `#1234` reference in the title or body — 60 points,
   * an identical diff fingerprint on at least one shared file — 50 points,
     where the fingerprint ignores hunk line numbers and whitespace,
   * normalized title similarity (backport wording, branch names and
     references removed) — up to 50 points.

   A pair needs 50 points and at least one strong signal, or a title
   similarity of 0.6. The direction comes from the explicit reference;
   otherwise the newer branch line is the source (`main` > highest version >
   lowest PR number). Two backports of the same third PR are treated as
   siblings, not as a pair.
5. **Work order.** Backport sources come first, then independent PRs, then
   backport targets, then drafts. The suggested action column explains why.

## Limits of version 1.1

* **1000 open PRs** are scanned per analysis (the 1000 most recently updated).
  A larger repository gets a warning; the map and tables say so.
* One analysis costs one request per open PR. With a token (5000 requests per
  hour) a large scan is fine; without one it will stop early.
* At most **60 related PRs** are sent to the page and at most **30 PRs and 30
  files** are drawn on the map. The tables always show every visible PR, and
  the map title says when it shows fewer.
* GitHub omits `patch` for binary files and for very large diffs, and caps a
  PR diff at 3000 files. Such files still count as "touched" but have no line
  ranges, so they never produce a line-level overlap. The UI shows
  `no line data` for them.
* Only open PRs are compared. A merged or closed PR can be the starting
  point, but it is never listed as a related PR.
* The diff shown by GitHub applies to the merge base, not to the tip of the
  target branch, so line numbers are exact for the open PR as GitHub reports
  it.
* Backport detection is a heuristic. A rename of the title with no reference
  and no identical hunk will not be found.
* The cache lives in memory and is lost on restart. There is no database and
  no save file.

## Project layout

```
server.js              static server + /api/* proxy and analysis
lib/github.js          GitHub REST client, pagination, 2 minute TTL cache
lib/overlap.js         diff parsing and line-range intersection (pure)
lib/backports.js       backport heuristics (pure)
public/index.html      page shell
public/style.css       metro-map styling
public/app.js          fetch, layout and rendering
test/overlap.test.js   node:test unit tests for overlap
test/backports.test.js node:test unit tests for backports
```

`lib/overlap.js` is a plain UMD module: `require` in Node, and served as
`/shared/overlap.js` to the page, so the browser and the tests share one
implementation.

### API routes

| Route | Result |
| --- | --- |
| `GET /api/meta` | default repository, whether a token is set, cache TTL, limits |
| `GET /api/analyze?repo=owner/name&mode=pr&q=14210` | one analysis as JSON |
| `GET /api/analyze?...&stream=1` | the same analysis as NDJSON progress events, then `{type:"result"}` |
| `GET /api/rate-limit` | last seen GitHub rate-limit numbers |

One PR in the analysis result:

```json
{
  "number": 14210,
  "title": "Tempo tap: movable window and anti-double-tap filter",
  "author": "quietmouse",
  "baseRef": "main",
  "isDraft": false,
  "state": "open",
  "url": "https://github.com/mixxxdj/mixxx/pull/14210",
  "isStart": true,
  "files": [
    {
      "filename": "src/engine/bpm/bpmtap.cpp",
      "patch": "@@ -88,6 +90,7 @@ ...",
      "addedLines": [[91, 91]],
      "hasPatch": true
    }
  ]
}
```

`patch` is cut at 4000 characters on the way to the browser to keep the
response small. `addedLines` is always computed from the full patch on the
server.

## Tests

```bash
npm test       # or: node --test
```

The tests cover diff parsing, range merging, the 3-context-line rule,
intersecting and disjoint hunks, pair detection across files, title
normalization, reference extraction, diff fingerprints, branch ordering and
the backport rules with realistic mixxx fixtures. They need no network.

## Definition of done for this version

1. `npm install && npm start` serves the app on <http://localhost:3000> with
   no configuration except an optional `.env`.
2. "Start from a PR" with `mixxxdj/mixxx` and a real open PR draws the metro
   map with that PR, its files and every open PR that shares those files,
   with real numbers, titles, authors and branches.
3. "Start from a file" lists every open PR that touches the path.
4. Disjoint hunks get a grey connector, intersecting hunks get the amber one.
5. Branch filters, "Exclude drafts" and "Overlapping lines only" update the
   map, both tables and the four counters with the same rules.
6. Clicking a PR stop scrolls to and highlights its table row; clicking a
   table row opens the real `github.com` PR URL in a new tab.
7. Backport links are drawn as dashed violet arcs, and hovering a node dims
   everything outside its neighbourhood.
8. Anonymous rate-limit exhaustion shows a banner that asks for
   `GITHUB_TOKEN` and keeps the partial result.
9. `node --test` passes.
10. This README documents the tool, the token, the endpoints and the limits.

## Out of scope for v1

No accounts, no OAuth, no database, no deployment configuration, no HTTPS, no
multi-repository dashboard, no saved analyses, no scheduled scans, and no
write access to GitHub. The tool never posts a comment or changes a PR.
