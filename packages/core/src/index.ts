export {
  createNode,
  type BizziNode,
  type DispatchMethod,
  type ExtensionContext,
  type NodeCloseOptions,
  type NodeExtension,
  type NodeOptions,
  type Subscription,
} from './node.ts';
export {
  DEFAULT_KEEP_AWAKE,
  KeepAwake,
  macosPowerBackend,
  parseKeepAwakeSettings,
  parsePmsetPs,
  platformPowerBackend,
  readKeepAwakeSettings,
  type KeepAwakeOptions,
  type KeepAwakeWork,
  type PowerBackend,
  type PowerHold,
} from './power.ts';
export {
  automationStatus,
  buildPermissions,
  macosPermissionsBackend,
  parsePermissionId,
  platformPermissionsBackend,
  unsupportedPermissions,
  type PermissionFacts,
  type PermissionsBackend,
} from './permissions.ts';
export { startServer, CLOSE_UNAUTHORIZED, type BizziServer, type ServerOptions } from './server.ts';
export { createJsonLogger, isLogLevel, nullLogger, type JsonLoggerOptions } from './logger.ts';
export { EventBus, type EventBody, type EventListener } from './bus.ts';
export { AdapterRegistry, mergeCapabilities, PROBE_CACHE_MS, type ListingDecorator } from './agents.ts';
export {
  Sessions,
  TERMINAL_SNAPSHOT_MAX_BYTES,
  composePrepareStart,
  type ExtrasOff,
  type AgentEnvProvider,
  type CreateExtras,
  type HelperOptions,
  type Resolution,
  type Responder,
  type PrepareStart,
  type AgentProcessInfo,
  type PrepareStartResult,
  type StartHints,
  type RestartOutcome,
} from './sessions.ts';
export { RESTART_CAUSE_FILE, RESTART_CAUSE_MAX_AGE_MS, takeRestartCause, type RestartCause } from './restart-cause.ts';
export { Restarts, installKey, precheckProblem, staleReason, type RestartsDeps } from './restart.ts';
export { Workspaces, sanitizeBranch } from './workspaces.ts';
export { AUTO_TITLE_MAX, autoTitle, cleanSuggestedTitle, isPlaceholderTitle, messageText, type TitleSuggester } from './titles.ts';
export {
  DEFAULT_PERMISSION_MODE,
  DEFAULT_READ_TOKENS,
  DEFAULT_WAIT_MS,
  MAX_READ_TOKENS,
  MAX_WAIT_MS,
  OrchestrationSettingsStore,
  Orchestrator,
  PERMISSION_LEVELS,
  WAIT_UNTIL,
  approvalPaths,
  clampPermission,
  isInside,
  permissionLevel,
  type AddWorkspaceRequest,
  type AddWorkspaceResult,
  type AnswerRequest,
  type AnswerResult,
  linkedWorkspace,
  minBudget,
  type ChangedFile,
  type PendingItem,
  type ClampResult,
  type HelperMachine,
  type ReadOptions,
  type ReadResult,
  type StartHelperRequest,
  type StartHelperResult,
  type WaitResult,
  type WaitUntil,
} from './orchestration.ts';
export { WAKE_BATCH_MS, MAX_WAKES, HelperWaker, helperChange, type HelperChange } from './wake.ts';
export { addTurn, budgetReached, parseBudget, type Spent } from './budget.ts';
export { buildMachineInfo, detectContainer, detectHeadful, detectInstall } from './machine.ts';
export { BUILD_STAMP_FILE, CORE_ID_FILE, DESKTOP_BUILD_FILE, hashTree, machineBuild, readBuildStamp, readCoreId, readDesktopBuild } from './build.ts';
export type { BuildStamp, DesktopBuild, MachineBuildOptions } from './build.ts';
export {
  MANUAL_IMAGE_UPDATE_COMMAND,
  UPDATER_TOKEN_ENV,
  UPDATER_URL_ENV,
  holdUpdaterEnv,
  imageUpdateResult,
  requestImageUpdate,
  updaterClient,
  updaterStatus,
  type ImageUpdateResult,
  type ImageUpdatesOptions,
  type UpdaterFailure,
  type UpdaterNotConfigured,
  type UpdaterStatusResult,
} from './imageUpdates.ts';
export { normalizeRemoteUrl, parseBranchLine, parsePorcelainZ } from './git.ts';
// ---- cross-machine work (spec §5.4, §12.4, topology.md §6)
export { HUB_REQUEST_TIMEOUT_MS, HubPort, type HubPortState, type HubTransport } from './hub-port.ts';
export { Forks, MAX_FORK_BUNDLE_BYTES, buildBrief, type ForksDeps } from './fork.ts';
export {
  UsageTracker,
  USAGE_REPUBLISH_MS,
  mergeAccountUsage,
  newerOrSame,
  normalizeAccountUsage,
  sortAccountUsage,
  usageKey,
  type UsageTrackerOptions,
} from './usage.ts';
export { BASELINE_SAMPLES, BaselineTracker, baselinesExtension, median, type BaselineTrackerOptions } from './baselines.ts';
export { MAX_THEME_BYTES, MAX_THEME_NAME, MAX_THEMES, PrefsTable, ThemeTable, mergeUserPrefs, parseThemeSave, parseUserPrefsPatch, type ThemeSave } from './themes.ts';
export {
  DEFAULT_COMPLETE_LIMIT,
  FsBrowser,
  MAX_BROWSE_ENTRIES,
  MAX_COMPLETE_LIMIT,
  SOURCE_ROOTS,
  type BrowserOptions,
} from './browse.ts';
export {
  MAX_PIPELINE_STAGES,
  MAX_PLACEHOLDER_CHARS,
  Pipelines,
  parsePipelineSpec,
  pipelinesExtension,
  renderTemplate,
  type PipelinesDeps,
} from './pipelines.ts';
export {
  History,
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT,
  briefText,
  type HistoryScope,
  type HistorySearchParams,
  OVERVIEW_DEFAULT_LIMIT,
  OVERVIEW_MAX_LIMIT,
  inputText,
  isBizziPrompt,
  parseSince,
  type OverviewEntry,
  type OverviewFilter,
  type OverviewResult,
  type OverviewWaiting,
  type PeekResult,
} from './history.ts';
// Container images: switching the core in place (docs/fleet-updates.md §6.3). The supervisor itself
// (overlay/supervisor.ts) runs straight from the image and isn't exported.
export {
  CORE_SWITCH_EXIT_CODE,
  HEALTH_TIMEOUT_MS as CORE_HEALTH_TIMEOUT_MS,
  readCoreState,
  type CoreFailure,
  type CoreState,
} from './overlay/contract.ts';
export { cancelCoreSwitch, requestCoreSwitch, stageCore, supervisedCoreRoot } from './overlay/switch.ts';
// Fleet updates on a machine (docs/fleet-updates.md §6): putting a build's core together and switching onto it.
export { extractTarGz, readZipEntry, walkTar, type TarEntryInfo } from './fleet/archive.ts';
export { assembleCore, fleetCoreId, linkWorkspaces, type AssembleInput } from './fleet/assemble.ts';
export {
  ContainerInstaller,
  DesktopInstaller,
  HOST_WRAPPER,
  HOST_WRAPPER_MARKER,
  HostInstaller,
  installerFor,
  type CoreInstaller,
  type HostInstallerOptions,
  type InstallerContext,
} from './fleet/installers.ts';
export { DESKTOP_UI_DIR, DesktopUiLayers, type UiActivation, type UiLayerTarget } from './fleet/ui-layer.ts';
