/**
 * Runtime bridge pieces imported by the entry the sproutd pool generates for
 * each Worker. Public because the generated entry imports it by package name,
 * and published packages block `internal/`. This module must not reach
 * resource providers or pool code.
 *
 * @module
 */
export { withD1Migrations } from "./internal/Migrations.ts";
