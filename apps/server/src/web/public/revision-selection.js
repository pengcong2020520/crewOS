export function groupArtifactRevisions(items) {
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.artifact_id)) groups.set(item.artifact_id, []);
    groups.get(item.artifact_id).push(item);
  }
  return [...groups].map(([artifactId, revisions]) => ({
    artifactId, revisions: revisions.sort((a, b) => a.version - b.version),
  }));
}

export function revisionPair(group, baseVersion, targetVersion) {
  const available = new Set(group.revisions.map((item) => item.version));
  if (!available.has(baseVersion) || !available.has(targetVersion)) return null;
  return { artifactId: group.artifactId, baseVersion, targetVersion };
}

export function reconcileVisibleSelection(snapshot, chatId, projectId) {
  const nextChatId = snapshot.channels.some((channel) => channel.chatId === chatId)
    ? chatId : snapshot.channels[0]?.chatId ?? null;
  const nextProjectId = snapshot.projects.some((project) =>
    project.id === projectId && project.chatId === nextChatId) ? projectId : null;
  return { chatId: nextChatId, projectId: nextProjectId };
}

function revisionViewKey(detail) {
  const artifacts = detail.artifacts.map((item) => JSON.stringify([
    item.artifact_id, item.version, item.rel_path, item.content_sha256,
  ])).sort();
  const documents = detail.documents.map((item) => JSON.stringify([
    item.artifact_id, item.feishu_doc_id,
  ])).sort();
  return JSON.stringify([detail.project.id, artifacts, documents]);
}

// Keep the displayed comparison and in-progress select choices while SSE only changes project state.
export function createRevisionViewState() {
  let renderedKey = null;
  let request = 0;
  let selection = null;
  return {
    reset() { renderedKey = null; selection = null; request++; },
    shouldRender(detail) {
      const key = revisionViewKey(detail);
      if (key === renderedKey) return false;
      renderedKey = key;
      request++;
      return true;
    },
    select(projectId, pair) { selection = { projectId, ...pair }; return ++request; },
    isCurrent(ticket) { return ticket === request; },
    get selection() { return selection; },
  };
}
