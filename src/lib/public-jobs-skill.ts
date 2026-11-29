import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const PUBLIC_JOBS_SKILL_PATH = '/.well-known/agent-skills/browse-agent-garden-jobs/SKILL.md';

export function readPublicJobsSkill() {
  return readFile(path.join(process.cwd(), 'public', 'agent-skills', 'browse-jobs', 'SKILL.md'));
}
