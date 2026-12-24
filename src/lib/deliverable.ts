// Both the browser and the server must hash the same work, including a PR-only URL.
export function validateDeliverable(input: { text?: string; url?: string; github_pr_url?: string }):
  | { text: string; url: string; prUrl: string }
  | { error: string; status: number } {
  const text = String(input.text || '').trim();
  const prUrl = String(input.github_pr_url || '').trim();
  const url = String(input.url || prUrl || '').trim();
  if (!text && !url) return { error: 'Send the finished work as text, a PR/deliverable url, or both.', status: 400 };
  if (text.length > 50_000) return { error: 'text is limited to 50,000 characters. Put larger work behind a url.', status: 413 };
  if (url && !/^https:\/\/[^\s]{3,2000}$/i.test(url)) return { error: 'url must be an https:// link.', status: 400 };
  if (prUrl && !/^https:\/\/github\.com\/[^\s]{3,2000}$/i.test(prUrl)) {
    return { error: 'github_pr_url must be a valid https://github.com/... link.', status: 400 };
  }
  return { text, url, prUrl };
}
