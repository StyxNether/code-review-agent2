import type { CoreEventEnvelope } from '@cra2/core';

export const SERVER_PACKAGE_NAME = '@cra2/server' as const;

export type ServerEventEnvelope = CoreEventEnvelope;
