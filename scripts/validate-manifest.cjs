// Offline manifest validation (no Atlassian login). Usage:
//   node scripts/validate-manifest.cjs ./manifest.yml
// `forge lint` checks the same rules and more against Atlassian's servers.
//
// The published schema (@forge/manifest 13.11.0) predates `app.rovo`, which
// Atlassian's server requires for rovo:skill and rovo:mcp from 5 Jan 2027 and
// `forge lint` accepts. So that one property is checked here by hand, and the
// rest of the manifest is validated without it.
const fs = require('fs');
const path = require('path');
const yaml = require('yaml');
const { validate } = require('@forge/manifest');

const file = process.argv[2] || './manifest.yml';
const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'));
const rovo = doc.getIn(['app', 'rovo'])?.toJSON?.() ?? doc.getIn(['app', 'rovo']);
const problems = [];
if (rovo !== undefined) {
  if (typeof rovo.tag !== 'string' || !rovo.tag || rovo.tag.length > 8) problems.push('app.rovo.tag must be 1 to 8 characters');
  if (typeof rovo.description !== 'string' || !rovo.description || rovo.description.length > 100) problems.push('app.rovo.description must be 1 to 100 characters');
  if (!Array.isArray(rovo.keywords) || !rovo.keywords.length || rovo.keywords.join('').length > 50) problems.push('app.rovo.keywords must be a list of at most 50 characters in all');
  doc.deleteIn(['app', 'rovo']);
}
const usesRovoMetadata = /^\s*rovo:(skill|mcp):/m.test(fs.readFileSync(file, 'utf8'));
if (usesRovoMetadata && rovo === undefined) problems.push('app.rovo is required when rovo:skill or rovo:mcp is used');

// Next to the original, so resource paths (prompts/, skills/) still resolve.
const copy = path.join(path.dirname(path.resolve(file)), `.manifest-validate-${process.pid}.yml`);
fs.writeFileSync(copy, doc.toString());
const cleanup = () => fs.rmSync(copy, { force: true });
validate(false, copy).then((r) => {
  cleanup();
  for (const p of problems) console.log(`error: ${p}`);
  for (const e of r.errors || []) console.log(`${e.level} L${e.line ?? '?'}: ${e.message}`);
  const ok = r.success && !problems.length;
  console.log(ok ? 'OK' : 'FAILED');
  process.exit(ok ? 0 : 1);
}, (e) => {
  cleanup();
  console.log(`error: ${e?.message}`);
  process.exit(1);
});
