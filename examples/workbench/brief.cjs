// Print a preview for a selected synthetic snapshot. Nothing is submitted.
const { buildReport } = require('./report.js');
const id = process.argv[2] ?? '3';
if (!['1', '2', '3'].includes(id)) {
  console.error('Usage: node examples/workbench/brief.cjs [1|2|3]');
  process.exitCode = 1;
} else {
  console.log(buildReport(Number(id)).markdown);
}
