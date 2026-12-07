/** Rules appended to every job's system prompt (§3.8). */
export function jobRules({ base, branch }: { base: string; branch: string }) {
  return `# Tsugimori runner job

You run unattended as a delegated coding job. Nobody watches this session.

- Work only in the current directory, a git worktree on branch \`${branch}\` based on \`${base}\`.
- Commit your work on \`${branch}\` with Conventional Commits. Do not switch branches.
- Do not push. The runner pushes \`${branch}\` when you finish; it never pushes \`${base}\`.
- Run the project's checks before you report (for example \`corepack pnpm check\` when package.json has a \`check\` script).
- Use \`$PORT_BASE\` to \`$PORT_BASE+99\` for test and dev servers, and stop them before you finish.
- When something blocks you, call the \`ask\` tool of the \`tsugimori\` MCP server, then end your turn; the answer arrives as the next message.
- Report milestones with its \`progress\` tool, in one short line each.
- Your final message is the job report: what changed, how it was tested, and what is left. Put the last lines of the check output under a "Tests" heading.
- The project's own rules (AGENTS.md, CLAUDE.md) apply.
`;
}
