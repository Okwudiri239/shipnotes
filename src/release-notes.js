// ShipNotes — deterministic release-notes engine.
//
// Pure functions only: no Forge APIs, no network calls, no LLM calls.
// The Rovo agent narrates and drafts prose around this engine's output;
// the engine alone decides grouping, ordering and the document skeleton,
// so the notes are the same for the same input, every time.

export const PRIORITY_RANK = {
  Highest: 1,
  High: 2,
  Medium: 3,
  Low: 4,
  Lowest: 5,
};

// Group definitions, in the order the notes present them.
export const GROUP_DEFS = [
  { type: 'feature', label: 'New features', match: ['Story', 'Feature', 'New Feature', 'Epic'] },
  { type: 'bug', label: 'Bug fixes', match: ['Bug'] },
  { type: 'improvement', label: 'Improvements', match: ['Improvement'] },
  { type: 'other', label: 'Other changes', match: [] }, // catch-all for anything else
];

function groupDefFor(issueType) {
  const def = GROUP_DEFS.find((d) => d.match.includes(issueType));
  return def || GROUP_DEFS[GROUP_DEFS.length - 1];
}

function priorityRank(priorityName) {
  return PRIORITY_RANK[priorityName] ?? 6; // unknown or missing priority sorts last
}

function compareIssues(a, b) {
  const byPriority = priorityRank(a.priority) - priorityRank(b.priority);
  if (byPriority !== 0) return byPriority;
  return a.key.localeCompare(b.key);
}

// Normalize one raw Jira API issue into the shape the engine works with.
// Missing fields are tolerated: a half-filled issue still groups and sorts.
export function normalizeIssue(raw) {
  const fields = raw.fields || {};
  const issueType = fields.issuetype || {};
  return {
    key: raw.key || 'UNKNOWN',
    summary: fields.summary || '(no summary)',
    type: issueType.name || 'Task',
    isSubtask: issueType.subtask === true,
    status: (fields.status || {}).name || 'Unknown',
    priority: (fields.priority || {}).name || null,
    labels: Array.isArray(fields.labels) ? fields.labels : [],
    assignee: (fields.assignee || {}).displayName || null,
    resolutionDate: fields.resolutiondate || null,
  };
}

// Group normalized issues by type and sort within each group by
// priority (Highest first), then by issue key. Sub-tasks are left out of
// the notes — they belong to a parent story — but they are counted so the
// agent can mention them instead of silently dropping them.
export function groupIssues(issues) {
  const groupsByType = new Map();
  let subtasksExcluded = 0;

  for (const issue of issues) {
    if (issue.isSubtask) {
      subtasksExcluded += 1;
      continue;
    }
    const def = groupDefFor(issue.type);
    if (!groupsByType.has(def.type)) {
      groupsByType.set(def.type, { type: def.type, label: def.label, issues: [] });
    }
    groupsByType.get(def.type).issues.push(issue);
  }

  const groups = GROUP_DEFS
    .map((def) => groupsByType.get(def.type))
    .filter(Boolean)
    .map((group) => ({ ...group, issues: [...group.issues].sort(compareIssues) }));

  const total = groups.reduce((sum, group) => sum + group.issues.length, 0);
  return { total, subtasksExcluded, groups };
}

// One-line human summary of grouped issues, for chat answers.
export function summarizeGroups(grouped) {
  if (grouped.total === 0) return 'No issues in this release.';
  const parts = grouped.groups.map(
    (group) => `${group.issues.length} ${group.label.toLowerCase()}`,
  );
  let summary = `${grouped.total} issue${grouped.total === 1 ? '' : 's'}: ${parts.join(', ')}.`;
  if (grouped.subtasksExcluded > 0) {
    summary += ` (${grouped.subtasksExcluded} sub-task${grouped.subtasksExcluded === 1 ? '' : 's'} not listed.)`;
  }
  return summary;
}

// Deterministic Markdown skeleton for the release notes.
// The agent writes the real prose around this; the skeleton guarantees
// every shipped issue appears exactly once, under the right heading.
export function buildReleaseNotesMarkdown({ versionName, projectKey, grouped, tone = 'customer' }) {
  const lines = [];
  lines.push(`# Release notes — ${projectKey} ${versionName}`);
  lines.push('');
  if (tone === 'customer') {
    lines.push('Here is what is new in this release, in plain language.');
  } else {
    lines.push(`Internal changelog for ${projectKey} ${versionName}. Issue keys included for traceability.`);
  }
  lines.push('');
  lines.push(summarizeGroups(grouped));
  lines.push('');
  for (const group of grouped.groups) {
    lines.push(`## ${group.label}`);
    lines.push('');
    for (const issue of group.issues) {
      lines.push(`- **${issue.key}**: ${issue.summary}`);
    }
    lines.push('');
  }
  lines.push('Draft prepared by ShipNotes. Review before publishing.');
  return lines.join('\n');
}

// Escape text for Confluence storage format (an XHTML fragment).
export function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Inline Markdown formatting for a single line of already-escaped text:
// **bold**, `code`, [link text](url).
function inlineFormat(escapedLine) {
  return escapedLine
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
}

// Convert the small Markdown subset the notes use into Confluence storage
// format: headings, bullet lists, paragraphs, bold, code, links.
// Anything else is treated as a plain paragraph, so the converter never
// fails on agent-written text.
export function markdownToStorage(markdown) {
  const out = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of String(markdown).split('\n')) {
    const line = rawLine.trim();
    if (line === '') {
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${inlineFormat(escapeXml(heading[2]))}</h${level}>`);
      continue;
    }
    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${inlineFormat(escapeXml(bullet[1]))}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${inlineFormat(escapeXml(line))}</p>`);
  }
  closeList();
  return out.join('');
}

// Confluence REST v2 create-page payload. v2 needs the numeric spaceId
// (looked up from the space key), status 'draft' for a true draft, and
// body {representation, value}. The v1 /rest/api/content shape with
// space:{key} returned HTTP 500 from Forge asUser calls.
export function buildCreateDraftPayload({ spaceId, title, markdown }) {
  return {
    spaceId: String(spaceId),
    status: 'draft',
    title,
    body: { representation: 'storage', value: markdownToStorage(markdown) },
  };
}
