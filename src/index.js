import api, { route } from '@forge/api';
import {
  normalizeIssue,
  groupIssues,
  summarizeGroups,
  markdownToStorage,
} from './release-notes.js';

// ShipNotes — Forge action handlers for the ShipNotes Rovo agent.
//
// Design rules:
// - Reads run as the user (api.asUser), so the agent only sees what the
//   user is allowed to see. Nothing is read or written as the app.
// - No Forge LLM API calls anywhere: the grouping and the page body are
//   built by deterministic code in release-notes.js. The Rovo agent
//   supplies the words; this code supplies the facts and the structure.
// - Creating a page only ever creates a DRAFT. The title is marked as a
//   draft, and the agent's prompt forbids publishing without the user.

const MAX_RESULTS = 100;
const MAX_CONTEXT_PAGES = 3;

function requireInput(payload, name) {
  const value = payload && payload[name];
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error(`Missing required input: ${name}`);
  }
  return String(value).trim();
}

async function assertOk(response, what) {
  if (response.ok) return response;
  const body = await response.text().catch(() => '');
  throw new Error(`${what} failed (${response.status}): ${body.slice(0, 300)}`);
}

function escapeJqlString(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// GET /rest/api/3/project/{key}/version returns either a plain array or a
// paginated { values: [...] } object; both shapes are handled.
function asVersionList(data) {
  return Array.isArray(data) ? data : data.values || [];
}

function cleanVersion(version) {
  return {
    id: version.id,
    name: version.name,
    released: version.released === true,
    releaseDate: version.releaseDate || null,
  };
}

// Action: list-versions — list a Jira project's versions, unreleased first.
export const listVersions = async (payload) => {
  const projectKey = requireInput(payload, 'projectKey');
  const response = await assertOk(
    await api
      .asUser()
      .requestJira(route`/rest/api/3/project/${projectKey}/version`),
    `Listing versions for project ${projectKey}`,
  );
  const versions = asVersionList(await response.json()).map(cleanVersion);
  versions.sort((a, b) => {
    if (a.released !== b.released) return a.released ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
  return { projectKey, versions };
};

// Action: get-version-issues — fetch a version's closed issues and group
// them deterministically. This is the facts layer the agent drafts from.
export const getVersionIssues = async (payload) => {
  const projectKey = requireInput(payload, 'projectKey');
  const versionName = requireInput(payload, 'versionName');

  const versionsResponse = await assertOk(
    await api
      .asUser()
      .requestJira(route`/rest/api/3/project/${projectKey}/version`),
    `Listing versions for project ${projectKey}`,
  );
  const versions = asVersionList(await versionsResponse.json()).map(cleanVersion);
  const version = versions.find(
    (v) => v.name.toLowerCase() === versionName.toLowerCase(),
  );
  if (!version) {
    throw new Error(
      `No version named "${versionName}" in project ${projectKey}. ` +
        `Use list-versions to see the versions that exist.`,
    );
  }

  const jql =
    `project = ${projectKey} AND fixVersion = "${escapeJqlString(versionName)}" ` +
    `AND statusCategory = Done ORDER BY priority DESC, key ASC`;
  const fields = 'summary,issuetype,status,priority,labels,assignee,resolutiondate,created';
  const response = await assertOk(
    await api
      .asUser()
      .requestJira(
        route`/rest/api/3/search/jql?jql=${jql}&fields=${fields}&maxResults=${MAX_RESULTS}`,
      ),
    `Searching issues for version ${versionName}`,
  );
  const data = await response.json();
  const grouped = groupIssues((data.issues || []).map(normalizeIssue));
  return {
    projectKey,
    versionName: version.name,
    version,
    ...grouped,
    summary: summarizeGroups(grouped),
  };
};

// Action: get-confluence-context — find Confluence pages connected to one
// Jira issue, so the agent can quote real context instead of guessing.
// Linked pages come first (via the issue's remote links); a CQL text
// search for the issue key fills in the rest.
export const getConfluenceContext = async (payload) => {
  const issueKey = requireInput(payload, 'issueKey');
  const pages = [];
  const seen = new Set();

  const addPage = (title, url, excerpt, source) => {
    if (!url || seen.has(url) || pages.length >= MAX_CONTEXT_PAGES) return;
    seen.add(url);
    pages.push({ title: title || '(untitled page)', url, excerpt: (excerpt || '').slice(0, 500), source });
  };

  // 1. Pages linked from the issue itself.
  try {
    const linksResponse = await assertOk(
      await api
        .asUser()
        .requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`),
      `Reading remote links for ${issueKey}`,
    );
    const links = await linksResponse.json();
    for (const link of links || []) {
      const url = link.object && link.object.url;
      if (url && (url.includes('/wiki/') || url.includes('/confluence/'))) {
        addPage(link.object.title, url, '', 'linked');
      }
    }
  } catch (error) {
    // A missing link list must not kill the whole lookup; CQL still runs.
    console.log(`Remote links unavailable for ${issueKey}: ${error.message}`);
  }

  // 2. Pages that mention the issue key.
  if (pages.length < MAX_CONTEXT_PAGES) {
    const cql = `text ~ "${escapeJqlString(issueKey)}"`;
    const searchResponse = await assertOk(
      await api
        .asUser()
        .requestConfluence(
          route`/wiki/rest/api/search/cql?cql=${cql}&limit=${MAX_CONTEXT_PAGES}`,
        ),
      `Searching Confluence for ${issueKey}`,
    );
    const results = (await searchResponse.json()).results || [];
    for (const result of results) {
      const content = result.content || {};
      const links = content._links || {};
      const base = links.base || '';
      const webui = links.webui || '';
      addPage(content.title, base + webui, result.excerpt || '', 'search');
    }
  }

  return { issueKey, pages };
};

// Action: create-draft-page — save drafted notes as a Confluence page.
// The page is always marked as a draft in its title, and the body is
// converted from Markdown to Confluence storage format by deterministic
// code, so agent-written text can never break the page.
export const createDraftPage = async (payload) => {
  const spaceKey = requireInput(payload, 'spaceKey');
  const rawTitle = requireInput(payload, 'title');
  const content = requireInput(payload, 'content');

  const title = /draft/i.test(rawTitle) ? rawTitle : `${rawTitle} (Draft)`;
  const storageValue = markdownToStorage(content);

  const response = await assertOk(
    await api
      .asUser()
      .requestConfluence(route`/wiki/rest/api/content`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'page',
          title,
          space: { key: spaceKey },
          body: { storage: { value: storageValue, representation: 'storage' } },
        }),
      }),
    `Creating draft page "${title}"`,
  );
  const page = await response.json();
  const links = page._links || {};
  return {
    id: page.id,
    title: page.title,
    url: (links.base || '') + (links.webui || ''),
    status: page.status,
  };
};
