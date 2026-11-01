/** Fork-added settings paths that scope their content to one environment, like /settings/tools. */
const FORK_SETTINGS_ENVIRONMENT_PATHS: ReadonlySet<string> = new Set(["/settings/pipelines"]);

export function isForkSettingsEnvironmentPath(pathname: string): boolean {
  return FORK_SETTINGS_ENVIRONMENT_PATHS.has(pathname);
}
