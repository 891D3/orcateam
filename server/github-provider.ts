export type GithubNode = { id: string; title: string; state: string; url: string };
export type GithubSnapshot = { issues: GithubNode[]; pullRequests: GithubNode[]; checks: { id: string; name: string; state: string }[]; qaNodes: { id: string; state: string }[] };
export interface GithubProvider { readonly kind: 'mock'|'live-readonly'; readonly connected: boolean; projectSnapshot(projectId: string): Promise<GithubSnapshot> }

export class MockGithubProvider implements GithubProvider {
  readonly kind = 'mock' as const;
  readonly connected = false;
  async projectSnapshot(projectId: string): Promise<GithubSnapshot> {
    if (projectId !== 'PROJ-03') return { issues: [], pullRequests: [], checks: [], qaNodes: [] };
    return {
      issues: [{ id: 'MOCK-I-1', title: 'QA poller second-round findings', state: 'Open', url: '#' }, { id: 'MOCK-I-2', title: 'VM permission review', state: 'Open', url: '#' }, { id: 'MOCK-I-3', title: 'DOC charter validation', state: 'Open', url: '#' }],
      pullRequests: [{ id: 'MOCK-PR-208', title: 'Node/PostgreSQL runtime', state: 'Draft', url: '#' }, { id: 'MOCK-PR-211', title: 'QA app poller', state: 'Draft', url: '#' }],
      checks: [{ id: 'MOCK-CHECK-1', name: 'SellYond-200-CI', state: 'Passing' }],
      qaNodes: [{ id: 'MOCK-QA-1', state: 'Not connected' }],
    };
  }
}

export const githubProvider: GithubProvider = new MockGithubProvider();
