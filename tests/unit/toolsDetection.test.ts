import { describe, expect, it } from 'vitest';
import { allInstallHints, currentPlatform, toDetections } from '@/app/api/system/tools/detection';
import type { ToolsStatus } from '@/server/process/toolLocator';
import { installHints } from '@/server/process/installHints';

const base: Omit<ToolsStatus, 'mongodump' | 'mongorestore' | 'problems' | 'ok'> = {
  searched: [],
  minVersion: '100.9.0',
  hints: installHints('darwin'),
};

describe('adaptateur de détection des outils', () => {
  it('ne présente comme trouvé qu’un outil validé', () => {
    const tools = toDetections({
      ...base,
      ok: false,
      mongodump: { name: 'mongodump', path: '/opt/homebrew/bin/mongodump', version: '100.10.0', origin: 'path' },
      mongorestore: null,
      problems: [
        { name: 'mongorestore', code: 'VERSION_TOO_OLD', message: 'trop ancien', rejected: [{ path: '/usr/local/bin/mongorestore', reason: 'old' }] },
      ],
    });
    expect(tools).toEqual([
      { name: 'mongodump', status: 'found', path: '/opt/homebrew/bin/mongodump', version: '100.10.0', source: 'PATH', message: null },
      {
        name: 'mongorestore',
        status: 'outdated',
        path: '/usr/local/bin/mongorestore',
        version: null,
        source: null,
        message: expect.stringContaining('trop ancien'),
      },
    ]);
  });

  it('distingue introuvable et version illisible', () => {
    const tools = toDetections({
      ...base,
      ok: false,
      mongodump: null,
      mongorestore: null,
      problems: [
        { name: 'mongodump', code: 'NOT_FOUND', message: '', rejected: [] },
        { name: 'mongorestore', code: 'VERSION_UNREADABLE', message: '', rejected: [] },
      ],
    });
    expect(tools.map((t) => t.status)).toEqual(['missing', 'error']);
    expect(tools[0]?.path).toBeNull();
  });

  it('renvoie les instructions des trois systèmes, le courant en premier', () => {
    expect(currentPlatform('win32')).toBe('windows');
    expect(currentPlatform('aix')).toBe('other');
    const hints = allInstallHints('linux');
    expect(hints.map((h) => h.os)).toEqual(['linux', 'macos', 'windows']);
    const mac = hints.find((h) => h.os === 'macos');
    expect(mac?.commands).toEqual([]);
    expect(mac?.notes[0]).toMatch(/archive macOS/);
    expect(mac?.notes.join(' ')).toMatch(/Homebrew peut exiger une version récente de Xcode/);
  });
});
