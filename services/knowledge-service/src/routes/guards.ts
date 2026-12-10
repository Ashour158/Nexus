import { PERMISSIONS, requirePermission } from '@nexus/service-utils';

/**
 * Knowledge-base route guards.
 *
 * These match the central route authorization exactly, on purpose. The
 * permission catalogue is the source of truth for which resource a path
 * belongs to, and `knowledge` is in it: `createService`'s global preHandler
 * already refuses any caller without a `knowledge:*` grant before a route
 * handler runs. Declaring a different set here (settings:read, tickets:read)
 * would advertise access that the central layer then denies, which is how you
 * get a screen that 403s in production and passes in a unit test.
 *
 * So: KB reads need `knowledge:read`, KB writes need `knowledge:manage`. Every
 * built-in agent role (SALES_REP, CUSTOMER_SUCCESS, SALES_MANAGER, MARKETING,
 * FINANCE, READ_ONLY) holds `knowledge:read`, which is what makes the KB usable
 * by the people who answer tickets; only ADMIN holds `knowledge:manage`.
 */
export const KB_READ = requirePermission(PERMISSIONS.KNOWLEDGE.READ);
export const KB_WRITE = requirePermission(PERMISSIONS.KNOWLEDGE.MANAGE);
