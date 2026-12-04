/** Runtime guards for Pi's structured system-prompt options, which arrive as `unknown`. */

import type { SystemPromptOptions } from './types.js';
import { isRecord } from './utils.js';

/** Whether a value is a string. */
export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/** Whether a value is an array of strings. */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isOptional<T>(value: unknown, isValue: (item: unknown) => item is T): boolean {
  return value === undefined || isValue(value);
}

function isArrayOf<T>(isItem: (item: unknown) => item is T): (value: unknown) => value is T[] {
  return (value): value is T[] => Array.isArray(value) && value.every((item) => isItem(item));
}

function isContextFile(value: unknown): value is { path: string; content: string } {
  return isRecord(value) && typeof value.path === 'string' && typeof value.content === 'string';
}

function isPromptSkill(
  value: unknown,
): value is NonNullable<SystemPromptOptions['skills']>[number] {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.filePath === 'string' &&
    typeof value.disableModelInvocation === 'boolean'
  );
}

function isRecordOf<T>(
  isItem: (item: unknown) => item is T,
): (value: unknown) => value is Record<string, T> {
  return (value): value is Record<string, T> =>
    isRecord(value) && Object.values(value).every((item) => isItem(item));
}

/** Pi's structured prompt options, checked field by field: the parser renders Pi's sections from them. */
export function isSystemPromptOptions(value: unknown): value is SystemPromptOptions {
  return (
    isRecord(value) &&
    typeof value.cwd === 'string' &&
    isOptional(value.customPrompt, isString) &&
    isOptional(value.appendSystemPrompt, isString) &&
    isOptional(value.selectedTools, isStringArray) &&
    isOptional(value.hiddenTools, isStringArray) &&
    isOptional(value.contextFiles, isArrayOf(isContextFile)) &&
    isOptional(value.skills, isArrayOf(isPromptSkill)) &&
    isOptional(value.toolSnippets, isRecordOf(isString)) &&
    isOptional(value.toolGuidelines, isRecordOf(isStringArray)) &&
    isOptional(value.promptGuidelines, isStringArray) &&
    isOptional(value.sections, isRecordOf(isString))
  );
}
