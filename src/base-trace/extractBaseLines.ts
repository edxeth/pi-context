import type { BaseLines } from './types.js';

/**
 * Extract tool and guideline bullet lines from Base prompt text.
 *
 * Supports both prompt shapes:
 *   - Pi 0.99+: fenced XML blocks, `<tools>` (tool bullets plus a trailing
 *     "In addition to the tools above" line) and `<rules>` (guideline bullets)
 *   - Older pi: plain "Available tools:" and "Guidelines:" headers
 *
 * Tool lines end at a closing tag, a blank line after collected bullets, or
 * the legacy "In addition to" / "Pi documentation" markers.
 */
export function extractBaseLines(baseText: string): BaseLines {
  const lines = baseText.split('\n');
  const toolLines: string[] = [];
  const guidelineLines: string[] = [];

  let section: 'none' | 'tools' | 'guidelines' = 'none';

  for (const line of lines) {
    if (line === '<tools>' || line.startsWith('Available tools:')) {
      section = 'tools';
      continue;
    }

    if (line === '<rules>' || line.startsWith('Guidelines:')) {
      section = 'guidelines';
      continue;
    }

    if (
      line === '</tools>' ||
      line === '</rules>' ||
      line.startsWith('In addition to the tools above') ||
      line.startsWith('Pi documentation')
    ) {
      section = 'none';
      continue;
    }

    if (section === 'tools') {
      if (line.startsWith('- ')) {
        toolLines.push(line);
      } else if (line.trim() === '') {
        if (toolLines.length > 0) {
          section = 'none';
        }
      }
    }

    if (section === 'guidelines') {
      if (line.startsWith('- ')) {
        guidelineLines.push(line);
      } else if (line.trim() === '') {
        if (guidelineLines.length > 0) {
          section = 'none';
        }
      }
    }
  }

  return { toolLines, guidelineLines };
}
