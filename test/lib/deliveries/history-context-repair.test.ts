import {describe,it,expect} from 'vitest';import {compactEvidence,parsePinnedDiff,changedLines} from '../../../scripts/repair-pr-history-context';
describe('complete historical evidence repair',()=>{
 it('verifies changed source lines independently of unchanged hunk context',()=>{
  const full='--- a/source\n+++ b/source\n@@ -1,3 +1,3 @@\n same\n-old\n+new\n+++counter\n';
  const compact='--- a/source\n+++ b/source\n@@ -2 +2 @@\n-old\n+new\n+++counter\n';
  expect(changedLines(full)).toEqual(changedLines(compact));expect(changedLines(full)).toContain('+++counter');
 });
 it('preserves handwritten code and assertions while replacing mechanical indexes and encoded binary bytes',()=>{
  const source='-expect(old).toBe(1)\n+expect(newValue).toBe(2)';expect(compactEvidence('src/test.ts',source)).toBe(source);
  expect(compactEvidence('.skyhook/graph.json','generated index')).toContain('sha256=');
  const html='+<img src="data:image/png;base64,'+'A'.repeat(512)+'">';const compact=compactEvidence('design.html',html);expect(compact).toContain('binary payload omitted');expect(compact).toContain('<img src=');
 });
 it('retains rename/binary file metadata and refuses incomplete diff correspondence',()=>{
  const num='1\t1\tsrc/a.ts\0-\t-\tasset.png\0';const patch='diff --git a/src/a.ts b/src/a.ts\n-old\n+new\ndiff --git a/asset.png b/asset.png\nBinary files differ\n';
  const files=parsePinnedDiff(num,patch,[]);expect(files).toHaveLength(2);expect(files[1].status).toBe('binary');expect(files[0].patch).toContain('+new');
  expect(()=>parsePinnedDiff(num,'diff --git a/src/a.ts b/src/a.ts\n',[])).toThrow('does not match');
 });
});
