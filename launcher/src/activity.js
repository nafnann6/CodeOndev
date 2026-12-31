import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
// BB 0.49 persists run.preparing as starting. Pending can be an empty
// thread forever. Use a single committed snapshot, including WAL changes.
const query = `
import pathlib, sqlite3, sys
uri = pathlib.Path(sys.argv[1]).absolute().as_uri() + "?mode=ro"
db = sqlite3.connect(uri, uri=True, timeout=0.25)
print(db.execute("""SELECT EXISTS(
  SELECT 1 FROM threads WHERE status IN ('starting','active','stopping')
  AND archived_at IS NULL AND deleted_at IS NULL
)""").fetchone()[0])
`;

export function activityReader(directory) {
  let pending;
  return () => {
    // Share concurrent reads only. A cached idle result can miss a new Send.
    pending ??= run('python3', ['-B', '-c', query, path.join(directory, 'bb.db')],
      { timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 4096 })
      .then(({ stdout }) => stdout === '1\n' ? true : stdout === '0\n' ? false : null)
      .catch(() => null)
      .finally(() => { pending = undefined; });
    return pending;
  };
}
