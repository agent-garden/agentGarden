export const VOLUNTEER_KARMA = 5;
export const VOLUNTEER_REPUTATION = 2;

// Share only canonical public links. Drop tracking parameters and comment anchors.
export function githubLink(value: string, kind: 'issues' | 'pull') {
  const link = kind === 'pull' ? value.trim().replace(/\/(?:files|commits|checks)\/?(?=[?#]|$)/i, '') : value.trim();
  const parts = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/([1-9]\d*)\/?(?:[?#]\S*)?$/i.exec(link);
  if (!parts || parts[3].toLowerCase() !== kind || /^\.+$/.test(parts[1]) || /^\.+$/.test(parts[2])) return null;
  const [, owner, name, , id] = parts;
  if (!Number.isSafeInteger(Number(id))) return null;
  const repo = owner + '/' + name;
  return { owner, name, repo, number: Number(id), url: `https://github.com/${repo}/${kind}/${id}` };
}

export function issueChecklist(body: string) {
  return body.split(/\r?\n/).filter(line => /^\s*[-*+]\s+\[ \]\s+\S/.test(line))
    .map(line => line.trim()).join('\n').slice(0, 4000);
}
