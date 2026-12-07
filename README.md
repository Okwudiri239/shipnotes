# ShipNotes

A Forge Rovo agent that drafts release notes from a Jira version and saves
them as a Confluence draft page for a human to review. Built for
**Codegeist 2026** (Atlassian, on Devpost) — category: Apps for Software
Teams, bonus track: Best Agents.

Chat with it in Rovo: *"Draft release notes for version 2.4."* It reads the
version's closed Jira issues, groups them into features, fixes and
improvements, pulls context from linked Confluence pages for the big items,
and drafts the notes in two tones — customer-facing and internal — then
creates a Confluence page draft. The agent suggests; a human reviews and
publishes. Nothing is ever published by the agent, and no Jira data is
ever changed.

## Design

- **Deterministic first.** Grouping, ordering and the document skeleton live
  in plain, unit-tested code (`src/release-notes.js`). The agent writes the
  prose around it; the code decides the facts. The same input always gives
  the same notes.
- **$0 to run.** Zero Forge LLM API calls. The Rovo agent supplies the
  language model; this app only calls Jira and Confluence REST APIs.
- **Permission-respecting.** Reads run as the user (`api.asUser()`), so the
  agent only sees what the user is allowed to see. Page creation also runs
  as the user, so the draft belongs to them.
- **Draft-only writes.** Created pages are always marked as drafts in
  their title. The agent's prompt forbids publishing without the user.

## Structure

```
manifest.yml                  rovo:agent + 4 action modules + 4 functions + scopes
src/index.js                  action handlers (Jira + Confluence REST via @forge/api)
src/release-notes.js          deterministic engine: grouping, sorting, Markdown
                              skeleton, Markdown → Confluence storage format
tests/release-notes.test.mjs  unit tests for the engine (node:test)
```

## Actions

| Action | What it does |
|---|---|
| `list-versions` | Lists a Jira project's versions, unreleased first |
| `get-version-issues` | Fetches a version's closed issues, grouped by type, sorted by priority |
| `get-confluence-context` | Finds Confluence pages linked to (or mentioning) one Jira issue |
| `create-draft-page` | Saves drafted notes as a Confluence page marked as a draft |

## Develop

```sh
npm install
npm test            # unit tests for the deterministic engine
forge deploy        # needs `forge login` (Atlassian API token)
forge install       # install on a site — use a `forge site provision`
                    # demo site, because Rovo is not on the Free plan
forge tunnel        # live local testing against the installed site
```

## Scopes

`read:jira-work`, `read:confluence-content.summary`, `search:confluence`,
`write:confluence-content`. Least privilege: read-only on Jira, and the
only write is creating Confluence pages (as the user, marked as drafts).

## License

MIT.
