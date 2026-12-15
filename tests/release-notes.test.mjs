import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeIssue,
  groupIssues,
  summarizeGroups,
  buildReleaseNotesMarkdown,
  markdownToStorage,
  escapeXml,
  buildCreateDraftPayload,
} from '../src/release-notes.js';

function issue(key, type, priority, summary = 'Some work') {
  return {
    key,
    fields: {
      summary,
      issuetype: { name: type, subtask: false },
      status: { name: 'Done' },
      priority: priority ? { name: priority } : null,
      labels: [],
      assignee: null,
      resolutiondate: '2026-12-01T10:00:00.000Z',
    },
  };
}

describe('normalizeIssue', () => {
  it('maps a full Jira issue to the engine shape', () => {
    const raw = issue('WEB-12', 'Bug', 'High', 'Checkout crashes');
    raw.fields.assignee = { displayName: 'Ada' };
    raw.fields.labels = ['payments'];
    const out = normalizeIssue(raw);
    assert.equal(out.key, 'WEB-12');
    assert.equal(out.summary, 'Checkout crashes');
    assert.equal(out.type, 'Bug');
    assert.equal(out.status, 'Done');
    assert.equal(out.priority, 'High');
    assert.equal(out.assignee, 'Ada');
    assert.deepEqual(out.labels, ['payments']);
    assert.equal(out.isSubtask, false);
  });

  it('tolerates missing fields', () => {
    const out = normalizeIssue({ key: 'WEB-99', fields: {} });
    assert.equal(out.key, 'WEB-99');
    assert.equal(out.summary, '(no summary)');
    assert.equal(out.type, 'Task');
    assert.equal(out.priority, null);
    assert.equal(out.assignee, null);
  });

  it('detects sub-tasks', () => {
    const raw = issue('WEB-13', 'Sub-task', 'Medium');
    raw.fields.issuetype.subtask = true;
    assert.equal(normalizeIssue(raw).isSubtask, true);
  });
});

describe('groupIssues', () => {
  it('groups by type in presentation order', () => {
    const grouped = groupIssues(
      [
        issue('WEB-3', 'Bug', 'High'),
        issue('WEB-1', 'Story', 'Medium'),
        issue('WEB-2', 'Improvement', 'Low'),
        issue('WEB-4', 'Task', 'Medium'),
      ].map(normalizeIssue),
    );
    assert.equal(grouped.total, 4);
    assert.deepEqual(
      grouped.groups.map((g) => g.label),
      ['New features', 'Bug fixes', 'Improvements', 'Other changes'],
    );
    assert.equal(grouped.groups[0].issues[0].key, 'WEB-1');
    assert.equal(grouped.groups[1].issues[0].key, 'WEB-3');
  });

  it('sorts by priority, then by key', () => {
    const grouped = groupIssues(
      [
        issue('WEB-9', 'Bug', 'Low'),
        issue('WEB-2', 'Bug', 'Highest'),
        issue('WEB-5', 'Bug', 'High'),
        issue('WEB-7', 'Bug', null),
        issue('WEB-1', 'Bug', 'High'),
      ].map(normalizeIssue),
    );
    assert.deepEqual(
      grouped.groups[0].issues.map((i) => i.key),
      ['WEB-2', 'WEB-1', 'WEB-5', 'WEB-9', 'WEB-7'],
    );
  });

  it('puts unknown types under Other changes', () => {
    const grouped = groupIssues([issue('WEB-1', 'Spike', 'Medium')].map(normalizeIssue));
    assert.equal(grouped.groups.length, 1);
    assert.equal(grouped.groups[0].label, 'Other changes');
  });

  it('excludes sub-tasks but counts them', () => {
    const sub = issue('WEB-2', 'Sub-task', 'Medium');
    sub.fields.issuetype.subtask = true;
    const grouped = groupIssues([issue('WEB-1', 'Story', 'High'), sub].map(normalizeIssue));
    assert.equal(grouped.total, 1);
    assert.equal(grouped.subtasksExcluded, 1);
    assert.equal(grouped.groups[0].issues[0].key, 'WEB-1');
  });

  it('handles an empty list', () => {
    const grouped = groupIssues([]);
    assert.equal(grouped.total, 0);
    assert.deepEqual(grouped.groups, []);
    assert.equal(grouped.subtasksExcluded, 0);
  });

  it('treats Epics as features', () => {
    const grouped = groupIssues([issue('WEB-1', 'Epic', 'High')].map(normalizeIssue));
    assert.equal(grouped.groups[0].label, 'New features');
  });
});

describe('summarizeGroups', () => {
  it('summarizes counts in plain language', () => {
    const grouped = groupIssues(
      [issue('WEB-1', 'Story', 'High'), issue('WEB-2', 'Bug', 'Low')].map(normalizeIssue),
    );
    assert.equal(summarizeGroups(grouped), '2 issues: 1 new features, 1 bug fixes.');
  });

  it('mentions excluded sub-tasks', () => {
    const sub = issue('WEB-2', 'Sub-task', 'Medium');
    sub.fields.issuetype.subtask = true;
    const grouped = groupIssues([issue('WEB-1', 'Story', 'High'), sub].map(normalizeIssue));
    assert.equal(
      summarizeGroups(grouped),
      '1 issue: 1 new features. (1 sub-task not listed.)',
    );
  });

  it('says so when there is nothing', () => {
    assert.equal(summarizeGroups(groupIssues([])), 'No issues in this release.');
  });
});

describe('buildReleaseNotesMarkdown', () => {
  it('builds a skeleton with every issue exactly once', () => {
    const grouped = groupIssues(
      [
        issue('WEB-1', 'Story', 'High', 'One-click checkout'),
        issue('WEB-2', 'Bug', 'Medium', 'Fix login loop'),
      ].map(normalizeIssue),
    );
    const md = buildReleaseNotesMarkdown({
      versionName: '2.4',
      projectKey: 'WEB',
      grouped,
      tone: 'customer',
    });
    assert.match(md, /^# Release notes — WEB 2\.4/m);
    assert.match(md, /## New features/);
    assert.match(md, /- \*\*WEB-1\*\*: One-click checkout/);
    assert.match(md, /## Bug fixes/);
    assert.match(md, /- \*\*WEB-2\*\*: Fix login loop/);
    assert.equal((md.match(/WEB-1/g) || []).length, 1);
    assert.equal((md.match(/WEB-2/g) || []).length, 1);
  });

  it('uses the internal tone when asked', () => {
    const grouped = groupIssues([issue('WEB-1', 'Story', 'High')].map(normalizeIssue));
    const md = buildReleaseNotesMarkdown({
      versionName: '2.4',
      projectKey: 'WEB',
      grouped,
      tone: 'internal',
    });
    assert.match(md, /Internal changelog/);
  });
});

describe('escapeXml', () => {
  it('escapes the characters that would break storage format', () => {
    assert.equal(escapeXml('a & b <c> d'), 'a &amp; b &lt;c&gt; d');
  });
});

describe('markdownToStorage', () => {
  it('converts headings, bullets, bold and paragraphs', () => {
    const storage = markdownToStorage(
      '# Release notes — WEB 2.4\n\n## New features\n\n- **WEB-1**: One-click checkout\n- **WEB-2**: Dark mode\n\nReview before publishing.',
    );
    assert.equal(
      storage,
      '<h1>Release notes — WEB 2.4</h1>' +
        '<h2>New features</h2>' +
        '<ul><li><strong>WEB-1</strong>: One-click checkout</li>' +
        '<li><strong>WEB-2</strong>: Dark mode</li></ul>' +
        '<p>Review before publishing.</p>',
    );
  });

  it('escapes user text so summaries cannot break the XML', () => {
    const storage = markdownToStorage('- **WEB-1**: Fix <script> & "quotes"');
    assert.match(storage, /Fix &lt;script&gt; &amp; "quotes"/);
    assert.doesNotMatch(storage, /<script>/);
  });

  it('converts links and code spans', () => {
    const storage = markdownToStorage('See [the guide](https://example.com) and run `npm test`.');
    assert.equal(
      storage,
      '<p>See <a href="https://example.com">the guide</a> and run <code>npm test</code>.</p>',
    );
  });

  it('never fails on plain text', () => {
    assert.equal(markdownToStorage('Just some words.'), '<p>Just some words.</p>');
    assert.equal(markdownToStorage(''), '');
  });
});

describe('buildCreateDraftPayload', () => {
  it('builds the Confluence v2 draft payload', () => {
    const payload = buildCreateDraftPayload({ spaceId: 12345, title: 'Release notes — MOBL 1.0 (Draft)', markdown: '# Hi\n\n- **MOBL-1**: Shipped' });
    assert.deepEqual(payload, {
      spaceId: '12345',
      status: 'draft',
      title: 'Release notes — MOBL 1.0 (Draft)',
      body: { representation: 'storage', value: '<h1>Hi</h1><ul><li><strong>MOBL-1</strong>: Shipped</li></ul>' },
    });
  });
});
