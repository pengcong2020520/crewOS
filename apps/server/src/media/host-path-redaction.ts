// Shared by the Feishu receipt boundary and private media briefs. Match path
// shape, including mounts such as /mnt and paths attached to Chinese prose.
const HOST_PATH_SHAPE = /\/[^\s"'<>，。；：、）】]+|[A-Za-z]:[\\/][^\s"'<>]+|\\\\[^\s"'<>]+/gu;

export function hasHostPathShape(value: string): boolean {
  return new RegExp(HOST_PATH_SHAPE.source, 'u').test(value);
}

export function redactHostPathShapes(value: string): string {
  return value.replace(HOST_PATH_SHAPE, '[path]');
}
