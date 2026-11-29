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
