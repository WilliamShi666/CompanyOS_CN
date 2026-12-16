import { describe, expect, test } from 'bun:test';
import { reservedDriveName, reservedNamesIn } from './reserved-names';

/**
 * Decisions AD30 and AD81: a Drive top-level name a person could take for
 * `/Config` in a listing is reserved while `path_access` is on. Each probe is
 * written with escapes, so the invisible and lookalike characters stay
 * readable.
 */
const refused = (paths: string[]) => {
  for (const path of paths) expect([path, reservedDriveName(path)]).toEqual([path, `/${path.split('/').filter(Boolean)[0]}`]);
};

describe('reservedDriveName: the names a person could take for the config folder', () => {
  test('any case, whitespace at either end, punctuation and symbols at the end', () => {
    refused(['/Config', '/config', '/CONFIG', '/Config ', '/ Config', '/Config.', '/Config...', '/config_', '/Config!', '/config-', '/config/notes.md', '/Config/a/b.md']);
  });

  test('fullwidth and other compatibility forms (NFKD)', () => {
    refused(['/Ｃｏｎｆｉｇ', '/Ⓒonfig']);
  });

  test('invisible characters around or inside the name (default-ignorable code points)', () => {
    refused(['/Config​', '/Con​fig', '/Con­fig', '/﻿Config', '/Conf‍ig', '/Config️', '/Con⁠fig']);
  });

  test('combining marks on a letter', () => {
    refused(['/Config̈', '/Cónfig', '/C̣onfig']);
  });

  test('letters that look like Latin ones: Cyrillic, Greek, small capitals, Cherokee; 1, I, l and 0', () => {
    refused(['/Сonfig', '/cоnfig', '/Cοnfig', '/Confіg']);
    refused(['/ᴄᴏɴꜰɪɢ']);
    refused(['/Ꮯonfig']);
    refused(['/c0nfig', '/ConfIg', '/Conf1g']);
  });

  test('every other name is free: Agents and Skills (AD81), a leading dot or underscore, a longer name', () => {
    for (const path of ['/', '', '/Agents', '/agents', '/Agents/alpha', '/Skills', '/skills', '/.config', '/_config', '/__config', '/-config', '/team', '/configs', '/Configuration', '/conf', '/Users/config', '/team/Config']) {
      expect([path, reservedDriveName(path)]).toEqual([path, null]);
    }
  });
});

describe('reservedNamesIn: the reserved names a Drive tree holds', () => {
  test('a top-level entry or a grant path named as /Config, in byte order; /Agents and /Skills pass', () => {
    const top = [{ path: '/Agents' }, { path: '/Skills' }, { path: '/team' }, { path: '/config' }];
    expect(reservedNamesIn({ top, grants: [] })).toEqual(['/config']);
    expect(reservedNamesIn({ top: [{ path: '/team' }], grants: ['/Config/a', '/Agents/alpha'] })).toEqual(['/Config']);
    expect(reservedNamesIn({ top: [{ path: '/Agents' }], grants: ['/Agents'] })).toEqual([]);
  });
});
