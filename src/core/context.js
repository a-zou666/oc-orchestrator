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

export function estimateTokens(textOrCharacters) {
  const characters = typeof textOrCharacters === "number" ? textOrCharacters : String(textOrCharacters ?? "").length;
  if (!Number.isSafeInteger(characters) || characters < 0) throw new TypeError("Context length must be a non-negative safe integer.");
  return Math.ceil(characters / 4);
}

export function createCompactionCheckpoint(scope, beforeCharacters, afterCharacters, compactionCount, archive = {}) {
  if (!scope || !Number.isSafeInteger(beforeCharacters) || beforeCharacters < 0 ||
      !Number.isSafeInteger(afterCharacters) || afterCharacters < 0 ||
      !Number.isInteger(compactionCount) || compactionCount < 1) {
    throw new TypeError("Compaction checkpoint requires a scope, valid lengths, and a positive count.");
  }
  const beforeTokens = estimateTokens(beforeCharacters);
  const afterTokens = estimateTokens(afterCharacters);
  return {
    scope,
    beforeTokens,
    afterTokens,
    savedTokens: Math.max(0, beforeTokens - afterTokens),
    compactedAt: new Date().toISOString(),
    compactionCount,
    ...archive
  };
}

/** Retain the original goal plus the most recent N exchanges, and fold the rest into a bounded archive. */
export function compactInteractionHistory(messages, originalRequest, recentRounds = 4, excerptLimit = 240) {
  if (!Array.isArray(messages) || !Number.isInteger(recentRounds) || recentRounds < 1) {
    throw new TypeError("Interaction history must be an array and recentRounds must be a positive integer.");
  }
  const originalIndex = messages.findIndex((message) => typeof message === "string"
    ? message === originalRequest
    : message?.role === "user" && message.content === originalRequest);
  const original = originalIndex >= 0 ? [messages[originalIndex]] : [];
  const keptStart = Math.max(0, messages.length - recentRounds * 2);
  const recent = messages.slice(keptStart);
  const keptIndexes = new Set([...(originalIndex >= 0 ? [originalIndex] : []), ...recent.map((_, index) => keptStart + index)]);
  const archived = messages.filter((_, index) => !keptIndexes.has(index));
  const condensed = originalIndex >= keptStart ? recent : [...original, ...recent];
  const archive = archived.length ? {
    archivedInteractions: archived.length,
    archiveSummary: archived.slice(-Math.min(archived.length, 8)).map((message) => ({
      role: String(message?.role ?? (typeof message === "string" ? "user" : "unknown")),
      excerpt: String(typeof message === "string" ? message : message?.content ?? "").replace(/\s+/g, " ").slice(0, excerptLimit)
    }))
  } : { archivedInteractions: 0, archiveSummary: [] };
  return { messages: condensed, archive };
}

/** Fold only complete assistant/tool groups so no provider is given an orphaned tool call. */
export function foldToolTranscript(messages, recentRounds = 4) {
  if (!Array.isArray(messages) || !messages.length || !Number.isInteger(recentRounds) || recentRounds < 1) {
    throw new TypeError("Transcript folding requires messages and a positive recentRounds value.");
  }
  const groups = [];
  let index = 1;
  while (index < messages.length) {
    const start = index;
    if (messages[index]?.role === "assistant") {
      index += 1;
      while (index < messages.length && messages[index]?.role === "tool") index += 1;
    } else {
      index += 1;
    }
    groups.push(messages.slice(start, index));
  }
  const archived = groups.slice(0, Math.max(0, groups.length - recentRounds));
  // Recent turns remain verbatim, including paired calls and complete tool output.
  const recent = groups.slice(-recentRounds);
  const folded = archived.flat();
  const archive = {
    archivedRounds: archived.length,
    archivedMessages: folded.length,
    archivedToolOutputs: folded.filter((message) => message?.role === "tool").length,
    archivedToolNames: [...new Set(folded.filter((message) => message?.role === "tool").map((message) => String(message.name ?? "tool")))].slice(0, 12)
  };
  return { messages: [messages[0], ...recent.flat()], archive };
}
