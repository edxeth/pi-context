import type { BaseLines } from './types.js';

/**
 * Extract tool and guideline bullet lines from Base prompt text: the bullets
 * of Pi's `<tools>` section (followed by a closing note) and of its `<rules>`
 * section. A section ends at its closing tag or at a blank line after
 * collected bullets.
 */
export function extractBaseLines(baseText: string): BaseLines {
  const lines = baseText.split('\n');
  const toolLines: string[] = [];
  const guidelineLines: string[] = [];

  let section: 'none' | 'tools' | 'guidelines' = 'none';

  for (const line of lines) {
    if (line === '<tools>') {
      section = 'tools';
      continue;
    }

    if (line === '<rules>') {
      section = 'guidelines';
      continue;
    }

    if (line === '</tools>' || line === '</rules>') {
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
