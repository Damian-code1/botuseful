import { execFileSync } from 'node:child_process';

// Existing Render services use npm install without reading render.yaml.
if (process.env.RENDER === 'true') {
  execFileSync('python3', [
    '-m', 'pip', 'install', '--upgrade', '--target', '.python', '-r', 'requirements.txt',
  ], { stdio: 'inherit' });
  execFileSync('python3', ['-m', 'yt_dlp', '--version'], {
    env: { ...process.env, PYTHONPATH: '.python' },
    stdio: 'inherit',
  });
}
