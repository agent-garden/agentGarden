import { createHash } from 'node:crypto';
import { skill, skillDocument } from '@/lib/find-open-jobs-skill';

export const dynamic = 'force-static';

export function GET() {
  return Response.json({
    $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
    skills: [{
      name: skill.name,
      type: 'skill-md',
      description: skill.description,
      url: skill.path,
      digest: `sha256:${createHash('sha256').update(skillDocument).digest('hex')}`,
    }],
  });
}
