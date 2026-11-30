import { describe, expect, it } from "bun:test"
import { type Exec, type ExecResult, GhClient, GhError, parsePrChecks, parseRunList, repoRef } from "./gh.ts"
import { REVIEW_SNAPSHOT_QUERY } from "./gh-review.ts"
import type { CommitSha, PushTarget } from "./types.ts"

const RUN_LIST_JSON = JSON.stringify([
  {
    databaseId: 101,
    displayTitle: "feat: nova feature",
    workflowName: "CI",
    status: "completed",
    conclusion: "failure",
    url: "https://github.com/o/r/actions/runs/101",
    headBranch: "feat/x",
  },
  {
    databaseId: 102,
    displayTitle: "feat: nova feature",
    workflowName: "Deploy",
    status: "in_progress",
    conclusion: "",
    url: "https://github.com/o/r/actions/runs/102",
    headBranch: "feat/x",
  },
])

const PR_JSON = JSON.stringify({
  number: 12,
  title: "feat: nova feature",
  url: "https://github.com/o/r/pull/12",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "APPROVED",
  statusCheckRollup: [
    {
      __typename: "CheckRun",
      name: "build",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://x/ci",
      workflowName: "CI",
    },
    {
      __typename: "StatusContext",
      context: "ci/jenkins",
      state: "FAILURE",
      targetUrl: "https://x/j",
    },
  ],
})

describe("parseRunList", () => {
  it("parses gh run list JSON into typed workflow runs", () => {
    const runs = parseRunList(RUN_LIST_JSON)
    expect(runs).toHaveLength(2)
    expect(runs[0]?.id).toBe(101)
    expect(runs[0]?.conclusion).toBe("failure")
    expect(runs[1]?.conclusion).toBeNull()
    expect(runs[1]?.status).toBe("in_progress")
  })
})

describe("repoRef", () => {
  it("parses https and scp-style remote URLs", () => {
    expect(repoRef("https://github.com/o/r")).toEqual({ host: "github.com", slug: "o/r" })
    expect(repoRef("https://ghe.example.com/acme/widget.git")).toEqual({
      host: "ghe.example.com",
      slug: "acme/widget",
    })
    expect(repoRef("git@github.com:o/r.git")).toEqual({ host: "github.com", slug: "o/r" })
  })

  it("rejects URLs that are not owner/repo or carry credentials", () => {
    expect(repoRef("https://github.com/only-owner")).toBeNull()
    expect(repoRef("not a url")).toBeNull()
    expect(repoRef("https://user:token@github.com/o/r")).toBeNull()
    expect(repoRef("http://evil.example/o/r")).toBeNull()
    expect(repoRef("https://github.com/o/r?x=1")).toBeNull()
  })

  it("accepts a plain scp remote without credentials or query data", () => {
    expect(repoRef("git@ghe.example.com:o/r.git")).toEqual({ host: "ghe.example.com", slug: "o/r" })
  })
})

describe("parsePrChecks", () => {
  it("marks in-progress check runs as pending and skips unknown rollup entries", () => {
    const checks = parsePrChecks([
      { __typename: "CheckRun", name: "build", status: "IN_PROGRESS", conclusion: "", workflowName: "CI" },
      { __typename: "SomethingElse" },
    ])
    expect(checks).toEqual([
      { name: "build", workflowName: "CI", status: "pending", state: "IN_PROGRESS", url: null },
    ])
  })
})

function scriptedExec(script: Record<string, string | ExecResult>): Exec {
  return async (argv) => {
    const key = argv.join(" ")
    for (const [pattern, response] of Object.entries(script)) {
      if (key.startsWith(pattern)) {
        return typeof response === "string" ? { exitCode: 0, stdout: response, stderr: "" } : response
      }
    }
    return { exitCode: 1, stdout: "", stderr: `no script for: ${key}` }
  }
}

const GIT_REMOTE_SCRIPT = {
  "git rev-parse --abbrev-ref --symbolic-full-name @{push}": "origin/feat/x\n",
  "git remote get-url origin": "https://github.com/o/r.git\n",
}

describe("GhClient", () => {
  const sha = "abc123" as CommitSha
  const target: PushTarget = {
    sha,
    branch: "feat/x",
    repo: "github.com/o/r",
    repoUrl: "https://github.com/o/r",
    directory: "/repo-feature",
    sourceKind: "linked-worktree",
  }

  it("resolves the push repo from @{push} instead of gh's default (upstream in forks)", async () => {
    const client = new GhClient(scriptedExec(GIT_REMOTE_SCRIPT), "/repo")
    expect(await client.pushRepoUrl()).toBe("https://github.com/o/r")
  })

  it("falls back to origin when the branch has no @{push} target", async () => {
    const client = new GhClient(
      scriptedExec({ "git remote get-url origin": "https://github.com/o/r.git\n" }),
      "/repo",
    )
    expect(await client.pushRepoUrl()).toBe("https://github.com/o/r")
  })

  it("refuses an unsafe remote URL instead of passing it to gh", async () => {
    const client = new GhClient(
      scriptedExec({ "git remote get-url origin": "https://user:token@evil.example/o/r\n" }),
      "/repo",
    )

    await expect(client.pushRepoUrl()).rejects.toThrow(GhError)
  })

  it("uses an explicit push repo without consulting the working directory", async () => {
    const client = new GhClient(scriptedExec({}), "/wrong-repo", "https://ghe.example.com/acme/widget")

    expect(await client.pushRepoUrl()).toBe("https://ghe.example.com/acme/widget")
  })

  it("targets gh commands at the push repo", async () => {
    const seen: string[] = []
    const scripted = scriptedExec({
      ...GIT_REMOTE_SCRIPT,
      "gh run list": RUN_LIST_JSON,
    })
    const spying: typeof scripted = async (argv, cwd) => {
      seen.push(argv.join(" "))
      return scripted(argv, cwd)
    }
    const client = new GhClient(spying, "/repo")

    await client.listRuns(sha)

    expect(seen.some((cmd) => cmd.startsWith("gh run list -R https://github.com/o/r "))).toBe(true)
  })

  it("filters same-commit runs to the destination branch", async () => {
    const mixedBranches = JSON.stringify([
      ...JSON.parse(RUN_LIST_JSON),
      {
        databaseId: 103,
        displayTitle: "release",
        workflowName: "CI",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/o/r/actions/runs/103",
        headBranch: "release",
      },
    ])
    const client = new GhClient(scriptedExec({ "gh run list": mixedBranches }), "/repo", target.repoUrl)

    const runs = await client.listRuns(sha, "feat/x")

    expect(runs.map((run) => run.branch)).toEqual(["feat/x", "feat/x"])
  })

  it("finds the open PR for a branch with normalized checks and commit count", async () => {
    const client = new GhClient(
      scriptedExec({
        ...GIT_REMOTE_SCRIPT,
        "gh pr view": PR_JSON,
        "gh api --hostname github.com repos/o/r/pulls/12": "3\n",
      }),
      "/repo",
    )

    const pr = await client.findPrForBranch("feat/x")

    expect(pr).toEqual({
      number: 12,
      title: "feat: nova feature",
      url: "https://github.com/o/r/pull/12",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      commitCount: 3,
      checks: [
        { name: "build", workflowName: "CI", status: "passing", state: "SUCCESS", url: "https://x/ci" },
        { name: "ci/jenkins", workflowName: null, status: "failing", state: "FAILURE", url: "https://x/j" },
      ],
    })
  })

  it("degrades gracefully when the commit count API is unavailable", async () => {
    const client = new GhClient(
      scriptedExec({
        ...GIT_REMOTE_SCRIPT,
        "gh pr view": PR_JSON,
      }),
      "/repo",
    )

    const pr = await client.findPrForBranch("feat/x")

    expect(pr?.commitCount).toBeNull()
  })

  it("returns null when no PR exists for the branch", async () => {
    const client = new GhClient(
      scriptedExec({
        ...GIT_REMOTE_SCRIPT,
        "gh pr view": {
          exitCode: 1,
          stdout: "",
          stderr: 'no pull requests found for branch "feat/x"',
        },
      }),
      "/repo",
    )

    expect(await client.findPrForBranch("feat/x")).toBeNull()
  })

  it("propagates gh failures other than a missing PR", async () => {
    const client = new GhClient(
      scriptedExec({
        ...GIT_REMOTE_SCRIPT,
        "gh pr view": { exitCode: 1, stdout: "", stderr: "authentication required" },
      }),
      "/repo",
    )

    expect(client.findPrForBranch("feat/x")).rejects.toBeInstanceOf(GhError)
  })

  it("builds a report with failure logs only for failed runs", async () => {
    const exec = scriptedExec({
      ...GIT_REMOTE_SCRIPT,
      "gh run list": RUN_LIST_JSON.replace('"in_progress"', '"completed"').replace('""', '"success"'),
      "gh run view": "line1\nline2\nBOOM: test failed\n",
      "gh pr view": PR_JSON,
    })
    const client = new GhClient(exec, "/repo", target.repoUrl)

    const report = await client.buildReport(target, 2)

    expect(report.runs).toHaveLength(2)
    expect(report.failedLogs).toHaveLength(1)
    expect(report.failedLogs[0]?.runId).toBe(101)
    expect(report.failedLogs[0]?.logTail).toBe("BOOM: test failed\n")
    expect(report.pr?.number).toBe(12)
    expect(report.repo).toBe("github.com/o/r")
    expect(report.sourceKind).toBe("linked-worktree")
    expect(report.directory).toBe("/repo-feature")
    expect(report.ruleFailures).toEqual([])
  })

  it("names the failing ruleset rules when the PR merge is blocked", async () => {
    const exec = scriptedExec({
      "gh run list": RUN_LIST_JSON.replace('"in_progress"', '"completed"').replace('""', '"success"'),
      "gh run view": "BOOM\n",
      "gh pr view": PR_JSON.replace('"CLEAN"', '"BLOCKED"'),
      "gh api --hostname github.com repos/o/r/pulls/12": "3\n",
      "gh api --hostname github.com repos/o/r/rulesets/rule-suites?": JSON.stringify([
        { id: 55, after_sha: "abc123", result: "fail" },
        { id: 44, after_sha: "older", result: "fail" },
      ]),
      "gh api --hostname github.com repos/o/r/rulesets/rule-suites/55": JSON.stringify({
        id: 55,
        rule_evaluations: [
          {
            rule_type: "commit_message_pattern",
            result: "fail",
            details: "Commit message must match ^(feat|fix):",
          },
          { rule_type: "required_linear_history", result: "pass", details: null },
        ],
      }),
    })
    const client = new GhClient(exec, "/repo", target.repoUrl)

    const report = await client.buildReport(target, 2)

    expect(report.ruleFailures).toEqual([
      { ruleType: "commit_message_pattern", message: "Commit message must match ^(feat|fix):" },
    ])
  })

  it("returns no rule failures when the rule-suites API is inaccessible", async () => {
    const exec = scriptedExec({
      "gh run list": RUN_LIST_JSON.replace('"in_progress"', '"completed"').replace('""', '"success"'),
      "gh run view": "BOOM\n",
      "gh pr view": PR_JSON.replace('"CLEAN"', '"BLOCKED"'),
    })
    const client = new GhClient(exec, "/repo", target.repoUrl)

    const report = await client.buildReport(target, 2)

    expect(report.pr?.mergeStateStatus).toBe("BLOCKED")
    expect(report.ruleFailures).toEqual([])
  })

  it("throws GhError with command context when gh fails", async () => {
    const client = new GhClient(scriptedExec({}), "/repo")
    expect(client.headSha()).rejects.toBeInstanceOf(GhError)
  })

  const REVIEW_RESPONSE = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          merged: false,
          reviewDecision: null,
          mergeStateStatus: "CLEAN",
          reviewThreads: { nodes: [] },
          reviews: { nodes: [] },
          comments: { nodes: [] },
        },
      },
    },
  })

  it("fetches the review snapshot via gh api graphql with the exact locked argv", async () => {
    const seen: string[][] = []
    const scripted = scriptedExec({ ...GIT_REMOTE_SCRIPT, "gh api graphql": REVIEW_RESPONSE })
    const spying: Exec = async (argv, cwd) => {
      seen.push([...argv])
      return scripted(argv, cwd)
    }
    const client = new GhClient(spying, "/repo")
    const before = Date.now()

    const snapshot = await client.reviewSnapshot(12)

    expect(seen.find((argv) => argv[1] === "api" && argv[2] === "graphql")).toEqual([
      "gh",
      "api",
      "graphql",
      "--hostname",
      "github.com",
      "-f",
      `query=${REVIEW_SNAPSHOT_QUERY}`,
      "-f",
      "owner=o",
      "-f",
      "name=r",
      "-F",
      "number=12",
    ])
    expect(snapshot.prNumber).toBe(12)
    expect(snapshot.fetchedAt).toBeGreaterThanOrEqual(before)
  })

  it("derives hostname, owner and name from the push repo URL (GHE)", async () => {
    const seen: string[][] = []
    const scripted = scriptedExec({ "gh api graphql": REVIEW_RESPONSE })
    const spying: Exec = async (argv, cwd) => {
      seen.push([...argv])
      return scripted(argv, cwd)
    }
    const client = new GhClient(spying, "/repo", "https://ghe.example.com/acme/widget")

    await client.reviewSnapshot(7)

    const graphql = seen.find((argv) => argv[1] === "api" && argv[2] === "graphql")
    expect(graphql).toContain("--hostname")
    expect(graphql).toContain("ghe.example.com")
    expect(graphql).toContain("owner=acme")
    expect(graphql).toContain("name=widget")
    expect(graphql).toContain("number=7")
  })

  it("throws GhError when the graphql call exits non-zero", async () => {
    const client = new GhClient(scriptedExec(GIT_REMOTE_SCRIPT), "/repo")

    expect(client.reviewSnapshot(12)).rejects.toBeInstanceOf(GhError)
  })
})
