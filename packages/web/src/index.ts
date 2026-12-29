import type { EventEnvelope } from '@cra2/protocol';

export const WEB_PACKAGE_NAME = '@cra2/web' as const;

export type WebEventEnvelope = EventEnvelope<unknown>;
