import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProjectLink } from '../modules/notifications/notification.service.js';

describe('Notification deep links (#386)', () => {
  it('builds canonical /projects/:id links', () => {
    expect(buildProjectLink('123e4567-e89b-12d3-a456-426614174000')).toBe(
      '/projects/123e4567-e89b-12d3-a456-426614174000',
    );
  });

  it('removes all /projects?id= links from milestone, proposal, and auto-release modules', () => {
    const files = [
      'src/modules/milestones/milestone.controller.ts',
      'src/modules/proposals/proposal.controller.ts',
      'src/modules/auto-release/autoRelease.service.ts',
    ];
    for (const rel of files) {
      const contents = readFileSync(join(process.cwd(), rel), 'utf8');
      expect(contents).not.toContain('/projects?id=');
      expect(contents).toContain('buildProjectLink(');
    }
  });
});
