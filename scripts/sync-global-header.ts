import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Refresh the offline menu and styles when a sibling landing checkout is available.
const ASSETS = ['global-navigation.json', 'global-header.css', 'brand/pixapps-icon.svg'];
const root = path.resolve(__dirname, '..');
const source = path.resolve(root, '../pixapps-landing/public');
if (fs.existsSync(path.join(source, 'global-navigation.json'))) {
  for (const asset of ASSETS) {
    if (!fs.existsSync(path.join(source, asset))) throw new Error('Global header sync source missing: ' + asset);
  }
  fs.mkdirSync(path.join(root, 'public/brand'), { recursive: true });
  for (const asset of ASSETS) {
    const target = path.join(root, asset.endsWith('.json') ? 'src' : 'public', asset);
    const contents = fs.readFileSync(path.join(source, asset));
    if (!fs.existsSync(target) || !contents.equals(fs.readFileSync(target))) fs.writeFileSync(target, contents);
  }
} else {
  console.info('Using checked-in PixApps navigation fallback.');
}
