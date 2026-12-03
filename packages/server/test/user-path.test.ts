import { describe, expect, test } from 'vitest';
import { withFolderOnPath } from '../src/user-path.ts';

const folder = 'C:\\Users\\Ana Ç\\.primum\\bin';
const env = { USERPROFILE: 'C:\\Users\\Ana Ç', LocalAppData: 'C:\\Users\\Ana Ç\\AppData\\Local' };

describe('withFolderOnPath', () => {
  test('adds the folder at the end, keeping every entry as it was', () => {
    expect(withFolderOnPath('%USERPROFILE%\\tools;C:\\Git\\cmd', folder, env)).toBe(`%USERPROFILE%\\tools;C:\\Git\\cmd;${folder}`);
  });

  test('an empty PATH, or one of only separators, gives just the folder', () => {
    expect(withFolderOnPath('', folder, env)).toBe(folder);
    expect(withFolderOnPath(' ;; ', folder, env)).toBe(folder);
  });

  test('a PATH that ends in a separator gets no second one', () => {
    expect(withFolderOnPath('C:\\Git\\cmd;;', folder, env)).toBe(`C:\\Git\\cmd;${folder}`);
  });

  test('is null when an entry names the folder in another case, with a trailing slash, or in quotes', () => {
    expect(withFolderOnPath(`C:\\Git\\cmd;${folder.toUpperCase()}`, folder, env)).toBeNull();
    expect(withFolderOnPath(`${folder}\\;C:\\Git\\cmd`, folder, env)).toBeNull();
    expect(withFolderOnPath(`"${folder}"`, folder, env)).toBeNull();
  });

  test('is null when an entry names the folder through a variable, whatever the case of its name', () => {
    expect(withFolderOnPath('%userprofile%\\.primum\\bin', folder, env)).toBeNull();
    expect(withFolderOnPath('%USERPROFILE%\\.primum\\bin\\', folder, env)).toBeNull();
  });

  test('an unknown variable stays as it is and matches nothing', () => {
    expect(withFolderOnPath('%NOPE%\\bin', folder, env)).toBe(`%NOPE%\\bin;${folder}`);
  });
});
