// Offline manifest validation (no Atlassian login). Usage:
//   npm i --no-save @forge/manifest@13.11.0 tslib && node validate-manifest.cjs ./manifest.yml
const { validate } = require('@forge/manifest');
validate(false, process.argv[2] || './manifest.yml').then((r) => {
  for (const e of r.errors || []) console.log(`${e.level} L${e.line ?? '?'}: ${e.message}`);
  console.log(r.success ? 'OK' : 'FAILED');
  process.exit(r.success ? 0 : 1);
});
