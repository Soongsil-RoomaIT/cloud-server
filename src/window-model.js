const { execFile } = require('node:child_process');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');
const script = path.join(projectRoot, 'model', 'window_recommendation.py');

function createWindowModelRunner(modelPath, python) {
  if (!modelPath) return null;
  const artifact = path.resolve(projectRoot, modelPath);
  let running;
  return async payload => {
    if (running) return null;
    running = new Promise((resolve, reject) => {
      const child = execFile(python, [script, 'predict', '--model', artifact], {
        cwd: projectRoot, timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true,
      }, (error, stdout) => {
        if (error) return reject(error);
        try {
          const output = JSON.parse(stdout);
          if (!['OPEN', 'CLOSE', 'HOLD'].includes(output?.action)) throw new Error('Invalid window model result');
          resolve(output);
        } catch (invalidOutput) {
          reject(invalidOutput);
        }
      });
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify(payload));
    });
    try {
      return await running;
    } finally {
      running = null;
    }
  };
}

module.exports = { createWindowModelRunner };
