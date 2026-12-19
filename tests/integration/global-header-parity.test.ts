import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
const root = process.cwd();
const astroHeader = fs.readFileSync(path.join(root, 'src/components/GlobalHeader.astro'), 'utf8');
const contextNav = fs.readFileSync(
  path.join(root, 'src/components/JuryPressContextNavigation.astro'),
  'utf8'
);

describe('Global navigation', () => {
  it('renders both menus from the shared snapshot and loads the live menu in production', () => {
    expect(astroHeader).toContain("import navigationData from '../global-navigation.json'");
    expect(astroHeader.match(/navigationData.map\(/g)).toHaveLength(2);
    expect(astroHeader).toContain('src="/global-header-media.js" data-pixapps-media="jurypress"');
    const source = path.resolve(root, '../pixapps-landing/public/global-navigation.json');
    if (fs.existsSync(source)) {
      expect(fs.readFileSync(path.join(root, 'src/global-navigation.json'), 'utf8')).toEqual(fs.readFileSync(source, 'utf8'));
    }
  });
});

function navLinks(source: string, binding: string): Array<{ label: string; href: string }> {
  const at = source.indexOf(`const ${binding} = [`);
  if (at === -1) throw new Error(`no '${binding}' declaration in this component`);

  const start = source.indexOf('[', at);
  const end = source.indexOf('];', start);
  if (end === -1) throw new Error(`'${binding}' has an unterminated array`);

  return source
    .slice(start + 1, end)
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('{'))
    .map(line => {
      const label = line.match(/label: '([^']*)'/)?.[1];
      const href = line.match(/withBase\('([^']*)'\)/)?.[1];
      if (!label || !href) throw new Error(`unparsable '${binding}' entry: ${line}`);
      return { label, href };
    });
}

describe('Mobile drawer parity with the JuryPress context nav', () => {
  it('offers every section the context nav offers, in the same order', () => {
    expect(navLinks(astroHeader, 'localNavLinks')).toEqual(navLinks(contextNav, 'navLinks'));
  });
});
