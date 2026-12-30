export const projectBuildManifest = {
  prompts: [
    ['AIO_PROJECT_OVERVIEW_SKILL', 'overview'],
    ['AIO_PROJECT_CONTEXT_SKILL', 'context'],
    ['AIO_PROJECT_AGENT_SKILL', 'agent'],
  ],
  tools: [
    ['init', ['draft']],
    ['policy', ['policy']],
    ['approvals', ['pending']],
    ['git', ['status', 'track']],
    ['usage', []],
    ['routing', ['routing']],
    ['automation', ['automation']],
    ['repos', ['plan', 'repository']],
    ['dependencies', []],
    ['handoff', ['handoff']],
    ['review', ['review']],
    ['messaging', ['messaging']],
    ['resources', ['resources']],
    ['limits', ['limits']],
  ],
}
