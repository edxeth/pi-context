/** User-visible persistence states for an installed skill. */
export enum DisableMode {
  ENABLED = 'enabled',
  MANUAL = 'manual',
  DISABLED = 'disabled',
}

/** Which Pi settings file a resource entry belongs to: the agent dir's or the project's `.pi/`. */
export enum SettingsScope {
  USER = 'user',
  PROJECT = 'project',
}

/** Provider-specific shapes used to estimate tool-definition tokens. */
export enum ToolEnvelope {
  COMPACT = 'compact',
  OPEN_AI_RESPONSES = 'openai-responses',
  OPEN_AI_CHAT = 'openai-chat',
  ANTHROPIC = 'anthropic',
  BEDROCK = 'bedrock',
  GOOGLE = 'google',
  MISTRAL = 'mistral',
}
