const fs = require('fs');
const os = require('os');
const path = require('path');

const targetDir = path.join(os.homedir(), '.gemini', 'antigravity-ide', 'mcp', 'piyapi');
const { TOOLS } = require('../dist/index.js');

if (!fs.existsSync(targetDir)) {
  fs.mkdirSync(targetDir, { recursive: true });
}

console.log(`Loaded ${TOOLS.length} tools from dist/index.js`);

let created = 0;
let updated = 0;

for (const tool of TOOLS) {
  const filePath = path.join(targetDir, `${tool.name}.json`);
  const schema = {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  };
  const content = JSON.stringify(schema, null, 2);
  const exists = fs.existsSync(filePath);
  fs.writeFileSync(filePath, content, 'utf8');
  if (exists) {
    updated++;
  } else {
    created++;
  }
}

console.log(`Sync complete: ${created} created, ${updated} updated in ${targetDir}`);
