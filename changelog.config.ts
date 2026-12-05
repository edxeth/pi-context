import { execFileSync } from 'node:child_process';

// changelogen config. CHANGELOG.md already lists the commits from v0.6.5 up to the
// rename to pi-context (36709a8) in its own section, so until the next release tag
// the generated changelog starts after the rename. Later runs start from the last tag.
const LAST_TAG_BEFORE_RENAME = 'v0.6.5';
const RENAME_COMMIT = '36709a836cfe91f6bf0ba78065680634d81fcacd';

const lastTag = execFileSync('git', ['describe', '--tags', '--abbrev=0'], {
  encoding: 'utf8',
}).trim();

export default {
  from: lastTag === LAST_TAG_BEFORE_RENAME ? RENAME_COMMIT : '',
};
