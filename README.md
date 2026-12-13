# PR Map

![PR Map page with sample data](docs/screenshot.png)

*The page with sample data.*

PR Map is a local web tool for GitHub pull requests. It shows the open pull
requests of one repository as a metro map, and it answers two questions that
the GitHub web page cannot answer:

1. Which other open pull requests change the same files, and do they change
   the same lines?
2. Which pull request is a backport of another one?

Each target branch is a line. Each pull request is a stop on its line. Each
changed file is a station between the lines. A connector turns amber when two
pull requests change the same lines.

The default repository is `mixxxdj/mixxx`. It has three active branches
(`main`, `2.6`, `2.5`), so one fix often exists as three pull requests. The
tool reads the branch list from the `base.ref` field of the open pull requests.
It works with any public repository.

This is version 1. The tool runs on one machine, for one user, and it is
read-only.

## Requirements

Node.js 18 or newer. There are no other dependencies and no build step.

## Run the tool

1. Run `npm install`. This step is optional, because there are no
   dependencies.
2. Run `npm start`, or `node server.js`.
3. Open <http://localhost:3000>.
4. Keep the repository field as `mixxxdj/mixxx`, or type another `owner/name`.
   The field accepts any public repository. The list in `REPOS` adds
   suggestions to it.
5. Select **Start from a PR** and type a pull request number. Or select
   **Start from a file** and type a path such as `src/engine/bpm/bpmtap.cpp`.
   A click on one of the two buttons moves the cursor to the field and selects
   the text in it.
6. Press **Analyze**.

`HOST` and `PORT` set the bind address. The default is `0.0.0.0:3000`. Use
`HOST=127.0.0.1` to keep the tool private to the machine.

## Set a GitHub token

GitHub gives 60 requests per hour for one IP address without a token. One
analysis uses one request for each open PR. The anonymous limit is not enough
for a large repository.

1. Create a personal access token with the `public_repo` scope. The token
   needs read access only.
2. Copy `.env.example` to `.env` and set the value:

   ```
   GITHUB_TOKEN=ghp_...
   ```

3. Restart the server.

The token stays on your machine. The server sends it only to the GitHub API,
and it never writes the token to the page or to the log. `.env` is in
`.gitignore`.

Without a token, the page shows a banner that asks for `GITHUB_TOKEN`. It
keeps the data that it could read.

## Settings

| Variable | Default | Use |
| --- | --- | --- |
| `GITHUB_TOKEN` | empty | GitHub personal access token |
| `DEFAULT_REPO` | `mixxxdj/mixxx` | repository at page start |
| `REPOS` | empty | optional list for the repository picker, for example `mixxxdj/mixxx,mixxxdj/manual` |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | bind address |
| `GITHUB_API_BASE` | `https://api.github.com` | API address, for GitHub Enterprise or a local test server |
| `CACHE_TTL_MINUTES` | `20` | minutes that GitHub data stays in memory |

## Read the page

* **Metro map**: the lines, the PR stops and the file stations. Hover a node to
  dim the rest. Click a PR stop to jump to its table row.
* **PR table**: one row for each pull request, in the suggested work order.
  Click a row to open the real pull request on github.com.
* **Hunks**: this column counts the `@@ -a,b +c,d @@` blocks of the pull
  request, over all changed files. It shows the size of the diff. A file
  without diff data adds no hunk.
* **Changes**: the first line shows the added lines (`+`) and the deleted
  lines (`-`) of the files in view. The second line shows the same numbers for
  the whole pull request. GitHub reports the numbers, so files without diff
  data count too.
* **Opened / Last activity / Comments / Tags**: the PR table also shows when
  each PR was opened, when it last changed (commit, comment or label), the
  number of conversation plus review comments, and up to three of its tags.
* **Cache** (trash icon, next to **Analyze**): this button empties the
  in-memory cache. The next scan reads GitHub again.
* **Overlap**: the amber badge shows a real line overlap. The grey badge shows
  a shared file without a line overlap.
* **Touched files table**: the PRs of each file, the line ranges, the branches
  and a conflict-risk bar.
* **Filters**: the branch chips, **Exclude drafts**, **Overlapping lines
  only** and the **Tag filter**. The filters change the map, the tables and
  the four counters together. The tag filter compares the text with the tags
  of each PR. Separate tags with a space or a comma. A plain tag must match.
  A tag with the prefix `-` or `!` must not match, for example
  `bug -draft` (bug yes, draft no).
* **How line overlap works**: open this panel in the sidebar to read the rules
  of the filters in short form.

## How the tool computes the result

1. **Added lines.** The tool reads each unified diff. A hunk header
   `@@ -a,b +c,d @@` sets the new-file line counter. A `+` line gets a range.
   A `-` line does not move the counter. A context line moves it. Neighbouring
   `+` lines become one range `[start, end]`.
2. **Overlap.** Both ranges grow by 3 lines on each side, and then the tool
   compares them. Two hunks up to 6 lines apart count as touching, because
   reviewers and git see one region.
3. **Hot files.** A PR-to-file connector is amber when the ranges of that PR
   cross the ranges of at least one other visible PR on the same file.
   A shared file alone stays grey.
4. **Backports.** The tool scores three signals. The two target branches must
   be different.
   * A `(#1234)` or `#1234` reference in the title or the body: 60 points.
   * The same diff fingerprint on one shared file: 50 points. The fingerprint
     ignores line numbers and spaces.
   * A similar title: up to 50 points. The tool removes backport words, branch
     names and references before the comparison.

   A pair needs 50 points and one strong signal, or a title similarity of 0.6.
   An explicit reference sets the direction. Without a reference, the newer
   branch is the source: `main`, then the highest version, then the lowest PR
   number. Two backports of the same third PR are siblings, not a pair.
5. **Work order.** The table shows backport sources first, then independent
   PRs, then backport targets, then drafts. The action column gives the reason.

## Limits

* The tool scans **1000 open pull requests**. It takes the 1000 most recently
  updated. A larger repository gets a warning.
* One analysis costs one request for each open PR, plus two requests for each
  PR shown in the table (conversation comments and review comments), when the
  cache is cold. A token allows 5000 requests per hour. Without a token, a
  large scan stops early.
* The server sends at most **60 related PRs** to the page. The map draws at
  most **30 PRs** and **30 files**. The tables show all visible PRs.
* GitHub gives no `patch` for binary files and for very large diffs. It caps a
  diff at 3000 files. These files count as changed, but they have no line
  ranges, so they never show a line overlap. The page marks them `no line
  data`.
* The tool compares open PRs only. A merged or closed PR can be the starting
  point, but it never appears as a related PR.
* GitHub shows the diff against the merge base. The line numbers are correct
  for the open PR as GitHub reports it.
* Backport detection is a heuristic. A renamed title without a reference and
  without the same hunks stays hidden.
* The cache is in memory and expires after 20 minutes. A restart clears it.
  The **Cache** button clears it at once. The cache is shared by all scans,
  so a second scan within 20 minutes costs almost no requests.

## API

All requests are read-only `GET` requests to REST API v3. The server makes
them.

| Endpoint | Use |
| --- | --- |
| `GET /repos/{owner}/{repo}/pulls?state=open` | open PRs: number, title, author, `base.ref`, `draft`, labels, body |
| `GET /repos/{owner}/{repo}/pulls/{number}` | one PR, when the start PR is not in the open list |
| `GET /repos/{owner}/{repo}/pulls/{number}/files` | changed files with the `patch` |
| `GET /repos/{owner}/{repo}/issues/{number}/comments?per_page=1` | conversation comment count, read from the `Link` header |
| `GET /repos/{owner}/{repo}/pulls/{number}/comments?per_page=1` | review comment count, read from the `Link` header |

The server reads the `Link` header for pagination. It reads 100 PRs per page
and 100 files per page.

The page uses these routes:

| Route | Result |
| --- | --- |
| `GET /api/meta` | default repository, repository list, token state, cache TTL, limits |
| `GET /api/analyze?repo=owner/name&mode=pr&q=14210` | one analysis as JSON |
| `GET /api/analyze?...&stream=1` | the same analysis as NDJSON progress events, then `{type:"result"}` |
| `GET /api/rate-limit` | the last rate-limit numbers |
| `POST /api/cache/clear` | empty the in-memory cache |

The only write route is `POST /api/cache/clear`. It changes local memory and
no GitHub data.

One PR in the result:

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
  "labels": ["bug", "dsp"],
  "hunks": 3,
  "additions": 179648,
  "deletions": 141006,
  "changedFiles": 42,
  "files": [
    {
      "filename": "src/engine/bpm/bpmtap.cpp",
      "patch": "@@ -88,6 +90,7 @@ ...",
      "additions": 12,
      "deletions": 3,
      "addedLines": [[91, 91]],
      "hasPatch": true
    }
  ]
}
```

The server cuts `patch` at 4000 characters before it sends the patch to the
browser. It always counts `addedLines` and `hunks` on the full patch.

## Tests

```bash
npm test       # or: node --test
```

The tests need no network. They cover the diff parsing, the range merging, the
3-context-line rule, the intersecting and disjoint hunks, the file pairs, the
title normalization, the references, the diff fingerprints, the branch order
and the backport rules. The fixtures use real mixxx data.

## Project layout

```
server.js              static server, /api routes, analysis
lib/github.js          GitHub client, pagination, 20 minute cache
lib/overlap.js         diff parsing and line ranges (no dependencies)
lib/backports.js       backport rules (no dependencies)
public/index.html      page
public/style.css       styles
public/app.js          fetch, layout, rendering
test/overlap.test.js   unit tests for overlap
test/backports.test.js unit tests for backports
```

`lib/overlap.js` is a UMD module. Node loads it with `require`. The server
serves the same file to the page as `/shared/overlap.js`. The browser and the
tests thus use one implementation.

## Out of scope

Version 1 has no account, no OAuth, no database, no deployment file, no HTTPS,
no multi-repository dashboard, no saved analysis, no scheduled scan and no
write access to GitHub. The tool never posts a comment and never changes a
pull request.
