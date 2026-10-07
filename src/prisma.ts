import { PrismaClient } from '@prisma/client';

/**
 * Lazily-created Prisma client singleton.
 *
 * Constructing the client does not open a connection, so importing this module
 * never requires DATABASE_URL. A connection is attempted on first query.
 */

let client: PrismaClient | undefined;

export function getPrisma(): PrismaClient {
  if (!client) {
    client = new PrismaClient();
  }
  return client;
}

export async function disconnectPrisma(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = undefined;
  }
}
