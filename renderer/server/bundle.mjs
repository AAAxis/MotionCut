// Bundles the Remotion composition into ./build (run at image build time).
import { bundle } from '@remotion/bundler';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = await bundle({
  entryPoint: path.join(root, 'src/index.jsx'),
  outDir: path.join(root, 'build'),
  publicDir: path.join(root, 'public'),
});
console.log('bundled to', out);
