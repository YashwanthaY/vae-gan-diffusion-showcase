import { describe, it, expect } from 'vitest';
import { CIFAR10_CLASSES, resolvePromptToClass } from '../config.js';
import { getCandidateGridUrls } from '../utils/tileAssembler.js';
import { resolveCifar10ClassIndex, getCachedStudioResponse } from '../services/gradioClient.js';

describe('CIFAR-10 Class Conditioning & Strict Class-Filtered Cached Fallback', () => {
  it('matches exact CIFAR-10 class order (0..9)', () => {
    const expected = [
      'airplane', 'automobile', 'bird', 'cat', 'deer',
      'dog', 'frog', 'horse', 'ship', 'truck',
    ];
    expect(CIFAR10_CLASSES.map((c) => c.name)).toEqual(expected);
    expect(CIFAR10_CLASSES.map((c) => c.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('maps canonical names and aliases to exact CIFAR-10 indices', () => {
    expect(resolveCifar10ClassIndex('airplane')).toBe(0);
    expect(resolveCifar10ClassIndex('plane')).toBe(0);
    expect(resolveCifar10ClassIndex('automobile')).toBe(1);
    expect(resolveCifar10ClassIndex('car')).toBe(1);
    expect(resolveCifar10ClassIndex('dog')).toBe(5);
    expect(resolveCifar10ClassIndex('truck')).toBe(9);
  });

  it('resolves prompts using word boundaries without partial-word hijacking', () => {
    expect(resolvePromptToClass('red dump truck')).toBe(9);
    expect(resolvePromptToClass('cargo ship at sea')).toBe(8);
    expect(resolvePromptToClass('scattered clouds')).toBe(null);
  });

  it('never mixes generic dog seed grids or other classes into DDPM cached pools', () => {
    const shortNames = ['plane', 'car', 'bird', 'cat', 'deer', 'dog', 'frog', 'horse', 'ship', 'truck'];
    const aliasToShort = { airplane: 'plane', automobile: 'car' };

    for (const c of CIFAR10_CLASSES) {
      const cls = c.name;
      const shortCls = aliasToShort[cls] || cls;
      const urls = getCandidateGridUrls('ddpm', cls);
      expect(urls.length).toBeGreaterThanOrEqual(7);
      for (const url of urls) {
        if (shortCls !== 'dog') {
          expect(url).not.toMatch(/ddpm_seed(42|123|256)\.png$/);
        }
        // Every URL must reference this class (either full or short name) and no other class
        const otherShorts = shortNames.filter((s) => s !== shortCls);
        for (const other of otherShorts) {
          expect(url).not.toMatch(new RegExp(`/${other}_seed`));
          expect(url).not.toMatch(new RegExp(`_class\\d+_${other}\\.png$`));
        }
      }
    }

    const truckUrls = getCandidateGridUrls('ddpm', 'truck');
    expect(truckUrls.every((u) => u.includes('truck'))).toBe(true);
  });

  it('getCachedStudioResponse returns strictly truck metadata and truck bank path when truck selected', async () => {
    const res = await getCachedStudioResponse({ cls_name: 'truck', seed: 1234, steps: 50, cfg: 1.5 });
    expect(res.class).toBe('truck');
    expect(res.class_idx).toBe(9);
    expect(res.per_model.ddpm.grid_png_b64).toContain('/img/bank/ddpm_raw/truck_seed');
  });
});
