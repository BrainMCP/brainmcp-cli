import { BRAINMCP_CLI_PACKAGE_SPEC } from '@brainmcp/agent-config';

/**
 * Entry scripts of runs that leave no `brainmcp` on the user's PATH: `npx`, `pnpm dlx` and `bunx` run a
 * cached copy, a plugin runs the copy it vendors (`cli/dist/`), and the hook runtime `init` installs, run
 * directly or through a project hook's `node -e`, cannot tell how the user installed the CLI.
 */
const NOT_ON_PATH = [
  /[\\/]_npx[\\/]/,
  /[\\/]dlx(?:[\\/]|-)/,
  /[\\/]bunx-/,
  /[\\/]cli[\\/]dist[\\/]/,
  /(?:^|[\\/])brainmcp-hook(?:-runtime\.mjs)?$/,
];

/**
 * A CLI command as a message tells the user to type it: `brainmcp <args>` after a global install,
 * otherwise through `npx`, as the setup commands run it.
 */
export function brainmcpCommand(args: string, entry: string | undefined = process.argv[1]): string {
  const needsNpx = Boolean(entry) && NOT_ON_PATH.some((pattern) => pattern.test(entry!));
  return `${needsNpx ? `npx --yes ${BRAINMCP_CLI_PACKAGE_SPEC}` : 'brainmcp'} ${args}`;
}
