export interface CacheEntry {
  /** Home-relative folder to delete. */
  path: string;
  /** Home-relative data folder of the app: a file open anywhere in it means the app runs. */
  data?: string;
  /** Name of the app bundle, without `.app`. */
  app?: string;
  /** Names of the programs that use a package cache, as a regular expression. */
  tools?: string;
}

const SUPPORT = 'Library/Application Support';

const app = (name: string, data: string, inside: string[], beside: string[] = []): CacheEntry[] =>
  [...inside.map((sub) => `${data}/${sub}`), ...beside].map((path) => ({ path, data, app: name }));

const PROFILE_CACHES = ['Default/Cache', 'Default/Code Cache', 'Default/GPUCache'];
const ELECTRON_CACHES = ['Cache', 'CachedData', 'Code Cache', 'GPUCache'];

const electron = (name: string, folder = name) =>
  app(name, `${SUPPORT}/${folder}`, ELECTRON_CACHES);

/**
 * All that `clean --caches` may delete, written out so that a folder added to a scanner never gets here by
 * itself. An entry must hold nothing but files its owner makes or downloads again, and no project may link
 * into it. That leaves out the pnpm store, Bun and Terraform (projects link into them), pre-commit (keeps
 * unstaged changes), Deno (localStorage), Poetry's virtualenvs, and blob_storage and logs of Electron apps.
 */
export const CACHES: readonly CacheEntry[] = [
  ...app('Arc', `${SUPPORT}/Arc/User Data`, PROFILE_CACHES, ['Library/Caches/Arc']),
  ...app('Google Chrome', `${SUPPORT}/Google/Chrome`, PROFILE_CACHES, [
    'Library/Caches/Google/Chrome',
  ]),
  ...app('Brave Browser', `${SUPPORT}/BraveSoftware/Brave-Browser`, PROFILE_CACHES, [
    'Library/Caches/BraveSoftware',
  ]),
  ...app('Microsoft Edge', `${SUPPORT}/Microsoft Edge`, PROFILE_CACHES, [
    'Library/Caches/Microsoft Edge',
  ]),
  ...app('Safari', 'Library/Safari', [], ['Library/Caches/com.apple.Safari']),
  ...app('Firefox', `${SUPPORT}/Firefox`, [], ['Library/Caches/Firefox']),

  ...electron('Claude'),
  ...electron('Cursor'),
  ...electron('Visual Studio Code', 'Code'),
  ...electron('Slack'),
  ...electron('Discord', 'discord'),
  ...electron('Notion'),
  ...electron('Figma'),
  ...electron('FigmaAgent', 'Figma Agent'),
  ...electron('Linear'),
  ...electron('Obsidian', 'obsidian'),
  ...electron('Postman'),
  ...electron('Insomnia'),
  ...electron('MongoDB Compass', 'mongodb-compass'),

  { path: '.npm/_cacache', tools: 'npm|npx' },
  // Holds the packages `pnpm dlx` runs from, so a program started from it counts as well.
  { path: 'Library/Caches/pnpm', tools: 'pnpm|pnpx' },
  { path: 'Library/Caches/Yarn', tools: 'yarn|yarnpkg' },
  { path: '.cache/yarn', tools: 'yarn|yarnpkg' },
  { path: '.cargo/registry/cache', tools: 'cargo|rustc|rust-analyzer' },
  { path: '.cargo/registry/src', tools: 'cargo|rustc|rust-analyzer' },
  { path: 'go/pkg/mod/cache', tools: 'go|gopls' },
  { path: 'Library/Caches/go-build', tools: 'go|gopls' },
  { path: '.gradle/caches', tools: 'gradlew?|\\S*GradleDaemon|\\S*GradleWrapperMain' },
  { path: 'Library/Caches/pip', tools: 'pip' },
  { path: 'Library/Caches/pypoetry/cache', tools: 'poetry' },
  { path: 'Library/Caches/pypoetry/artifacts', tools: 'poetry' },
  { path: 'Library/Caches/CocoaPods', tools: 'pod' },
  { path: 'Library/Caches/Composer', tools: 'composer' },
];
