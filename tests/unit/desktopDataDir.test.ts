import { describe, expect, it } from 'vitest';
import { defaultDesktopDataDir, resolveDesktopDataDir } from '../../electron/dataDir';
import { defaultDataDir } from '@/server/config/paths';

/**
 * L'application de bureau doit utiliser le même dossier de données que le mode navigateur
 * (connexions, historique, sauvegardes retrouvés d'un mode à l'autre).
 */
describe('electron/dataDir', () => {
  const home = '/home/u';
  const cases: [NodeJS.Platform, Record<string, string | undefined>][] = [
    ['darwin', {}],
    ['win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }],
    ['win32', {}],
    ['linux', {}],
    ['linux', { XDG_DATA_HOME: '/data/xdg' }],
    ['linux', { XDG_DATA_HOME: 'relative/ignored' }],
  ];
  it.each(cases)('matches the server default data dir on %s %j', (platform, env) => {
    expect(defaultDesktopDataDir(platform, env, home)).toBe(defaultDataDir(platform, env, home));
  });

  it('honours an absolute DATABRIDGE_DATA_DIR and rejects a relative one', () => {
    expect(resolveDesktopDataDir({ DATABRIDGE_DATA_DIR: '/tmp/dbx' })).toEqual({ dir: '/tmp/dbx', overridden: true, legacy: false });
    expect(() => resolveDesktopDataDir({ DATABRIDGE_DATA_DIR: 'rel/dir' })).toThrow(/doit être un chemin absolu/);
    expect(resolveDesktopDataDir({}).overridden).toBe(false);
  });
});
