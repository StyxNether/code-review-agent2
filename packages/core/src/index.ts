import type { EventEnvelope } from '@cra2/protocol';

export * from './config/index.js';
export * from './llm/index.js';

export const CORE_PACKAGE_NAME = '@cra2/core' as const;

export type CoreEventEnvelope = EventEnvelope<unknown>;
