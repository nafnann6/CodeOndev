import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
// The reviewed ACP recipe pins both the input archive and every patched file.
export const PINNED_ARCHIVE = JSON.parse(fs.readFileSync(
  new URL('../diagnostics/bb-acp-049.json', import.meta.url), 'utf8')).archiveSHA256;
export const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
export function transformPinnedFile(bytes, spec) {
  const digest = sha256(bytes);
  if (digest === spec.afterSHA256) return bytes;
  if (digest !== spec.beforeSHA256) throw new Error('ACP diagnostic baseline mismatch: ' + spec.file);
  let text = bytes.toString('utf8');
  for (const edit of [...spec.edits].sort((a,b) => b.start-a.start)) {
    if (text.slice(edit.start, edit.start+edit.old.length) !== edit.old) throw new Error('ACP diagnostic anchor mismatch: ' + spec.file);
    text = text.slice(0,edit.start)+edit.value+text.slice(edit.start+edit.old.length);
  }
  const output = Buffer.from(text);
  if (sha256(output) !== spec.afterSHA256) throw new Error('ACP diagnostic output mismatch: ' + spec.file);
  return output;
}
export function applyPinnedAcpPatch({ source, target, manifest }) {
  if (manifest.sha256 !== PINNED_ARCHIVE) throw new Error('ACP diagnostic requires the pinned BB archive');
  const recipeBytes = fs.readFileSync(path.join(source,'diagnostics/bb-acp-049.json'));
  const recipe = JSON.parse(recipeBytes);
  if (recipe.archiveSHA256 !== manifest.sha256 || recipe.sourceCommit !== manifest.sourceCommit) throw new Error('ACP recipe provenance mismatch');
  // Validate every input and output before touching the installed files. Partial
  // prior application is recoverable by accepting only exact original/patched bytes.
  const changes = recipe.files.map(spec => {
    if (spec.file.startsWith('/') || spec.file.split('/').includes('..')) throw new Error('Invalid ACP patch path');
    const file = path.join(target,spec.file), before = fs.readFileSync(file);
    return { file, before, after: transformPinnedFile(before,spec) };
  });
  for (const item of changes) if (!item.before.equals(item.after)) fs.writeFileSync(item.file,item.after);
  fs.writeFileSync(path.join(target,'.ondev-acp-diagnostic.json'),JSON.stringify({
    archiveSHA256: manifest.sha256, recipeSHA256: sha256(recipeBytes),
    files: recipe.files.map(({file,afterSHA256})=>({file,sha256:afterSHA256}))
  })+'\n');
  return { changed: changes.some(x=>!x.before.equals(x.after)), detail:'pinned ACP diagnostic patch' };
}
