/** Build the factual cross-stage handoff without a raw Executor transcript. */
export function buildHandoff(state, reason) {
  return {
    kind: "oc_compact_context",
    reason,
    request: state.request,
    userMessages: state.userMessages ?? [],
    plan: state.artifact,
    checks: state.checks,
    failures: (state.failureHistory ?? []).slice(-2),
    changedFiles: state.changedFiles ?? [],
    diffDigest: state.diffDigest ?? state.diffSummary,
    diffDirty: state.diffDirty ?? false,
    diffCaptured: state.diffCaptured ?? false,
    workspaceRevision: state.workspaceRevision ?? 0,
    workspaceRefresh: state.workspaceRefresh ?? null,
    diffMetadata: state.diffMetadata ?? null,
    nonGit: state.nonGit ?? state.diffMetadata?.nonGit ?? false,
    truncated: state.truncated ?? state.diffMetadata?.truncated ?? false,
    latestError: state.latestError ?? state.error?.message ?? null,
    executionSummary: state.executionSummary ?? null
  };
}

export function describeDiff(text) {
  const files = [...new Set([...text.matchAll(/^diff --git a\/(.+?) b\/(.+)\r?$/gm)].map((match) => match[2].trim()))];
  const additions = (text.match(/^\+(?!\+\+)/gm) ?? []).length;
  const deletions = (text.match(/^-(?!--)/gm) ?? []).length;
  const summary = text.length === 0 ? "Diff is empty." : files.length
    ? `${files.length} changed file(s), +${additions}/-${deletions}: ${files.slice(0, 40).join(", ")}`
    : `Unrecognized diff format: ${text.slice(0, 800)}`;
  const excerpts = text.split(/\r?\n/).filter((line) => /^[-+]/.test(line) && !/^(?:---|\+\+\+)/.test(line)).slice(0, 8).map((line) => line.slice(0, 200));
  return { files, summary, digest: [summary, ...excerpts].join("\n") };
}
