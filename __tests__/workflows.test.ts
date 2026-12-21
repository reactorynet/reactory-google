import workflows, { WORKFLOW_NAMES } from '../workflows';

describe('reactory-google workflows', () => {
  it('should define all 7 standard workflow names', () => {
    expect(WORKFLOW_NAMES).toHaveLength(7);
    expect(WORKFLOW_NAMES).toContain('SendEmailWorkflow');
    expect(WORKFLOW_NAMES).toContain('CreateEventWorkflow');
    expect(WORKFLOW_NAMES).toContain('GmailSyncWorkflow');
    expect(WORKFLOW_NAMES).toContain('CalendarSyncWorkflow');
    expect(WORKFLOW_NAMES).toContain('DriveSyncWorkflow');
    expect(WORKFLOW_NAMES).toContain('GmailChangesWorkflow');
    expect(WORKFLOW_NAMES).toContain('CalendarChangesWorkflow');
  });

  it('should export loaded workflow definitions array', () => {
    expect(Array.isArray(workflows)).toBe(true);
    expect(workflows.length).toBe(7);
    workflows.forEach((wf) => {
      expect(wf.nameSpace).toBe('google');
      expect(wf.version).toBe('1.0.0');
      expect(wf.name).toBeDefined();
    });
  });
});
