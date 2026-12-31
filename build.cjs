const fs = require('node:fs/promises');
const path = require('node:path');

const files = [
  'index.html', 'favicon.svg', 'style.css', 'speech.js', 'edge-speech.js',
  'app.js', 'library.js', 'library-ui.js', 'learning.js', 'package-ui.js', 'cloud-sync.js',
  'dexie.js', 'dexie.LICENSE'
];

async function build() {
  const dist = path.join(__dirname, 'dist');
  // dist is generated exclusively by this build; never publish stale files.
  await fs.rm(dist, { recursive: true, force: true });
  await fs.mkdir(dist, { recursive: true });
  await Promise.all(files.map(name => fs.copyFile(path.join(__dirname, name), path.join(dist, name))));
  await fs.writeFile(path.join(dist, 'learning.js'), browserLearning());
  console.log('Static frontend ready in dist/');
}
// Scope the unchanged CommonJS planner to this browser bundle.
function browserLearning() {
  const read = name => require('node:fs').readFileSync(path.join(__dirname, name), 'utf8');
  return read('learning.js') + '\n(function(module){\n' + read('learning-engine.js') +
    '\nglobalThis.ReciterEngine = module.exports;\n})({});\n' + read('learning-plan.js');
}
module.exports = { browserLearning };
if (require.main === module) build().catch(error => { console.error(error); process.exitCode = 1; });
