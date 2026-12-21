import { describe, expect, test } from "bun:test";
import type { GitStatusSummary, Workspace } from "./types";
import { workspaceDisplayName, workspaceGitTail } from "./workspaceTreeBadges";

function workspace({
  label,
  branch,
  linked = true,
}: {
  label: string;
  branch?: string;
  linked?: boolean;
}): Workspace {
  const gitStatus: GitStatusSummary = {
    branch,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    dirty: false,
  };
  return {
    workspace_id: "w1",
    number: 1,
    label,
    focused: false,
    pane_count: 1,
    tab_count: 1,
    agent_status: "unknown",
    worktree: {
      repo_key: "/repo/.git",
      repo_name: "repo",
      repo_root: "/repo",
      checkout_path: linked ? "/repo-worktree" : "/repo",
      is_linked_worktree: linked,
      git_status: gitStatus,
    },
  };
}

describe("workspace git tail", () => {
  test("names the repository only when the workspace name does not", () => {
    expect(
      workspaceGitTail(
        workspace({ label: "site", branch: "main", linked: false }),
      ),
    ).toBe("repo");
    expect(
      workspaceGitTail(
        workspace({ label: "Repo ", branch: "main", linked: false }),
      ),
    ).toBe("");
    // A worktree listed under its checkout already sits under the repo.
    expect(
      workspaceGitTail(workspace({ label: "spike", branch: "spike" }), true),
    ).toBe("");
  });

  test("names the branch unless it is main, master, or the name", () => {
    expect(
      workspaceGitTail(workspace({ label: "api", branch: "spike" }), true),
    ).toBe("spike");
    expect(
      workspaceGitTail(workspace({ label: "api", branch: "master" }), true),
    ).toBe("");
    expect(
      workspaceGitTail(
        workspace({ label: "feature ", branch: " feature" }),
        true,
      ),
    ).toBe("");
    expect(
      workspaceGitTail(
        workspace({ label: "site", branch: "spike", linked: false }),
      ),
    ).toBe("repo · spike");
    expect(workspaceGitTail(workspace({ label: "api" }), true)).toBe("");
  });

  test("falls back to the workspace id for the visible name", () => {
    const target = workspace({ label: "", branch: "w1" });
    expect(workspaceDisplayName(target)).toBe("w1");
    expect(workspaceGitTail(target, true)).toBe("");
    expect(workspaceGitTail({ ...target, worktree: undefined })).toBe("");
  });
});
